using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Security.AccessControl;
using System.Security.Cryptography.X509Certificates;
using System.Security.Principal;
using System.Threading;
using Map = System.Collections.Generic.Dictionary<string,object>;

[assembly: System.Reflection.AssemblyVersion("1.1.0.0")]
[assembly: System.Reflection.AssemblyFileVersion("1.1.0.0")]

namespace AgentVMware {
    internal sealed partial class Bridge {
        readonly IPAddress address,peer;
        readonly int port;
        readonly string clientPin,adminPin,state;
        readonly X509Certificate2 certificate;
        readonly Map config;
        readonly SemaphoreSlim sockets=new SemaphoreSlim(12);
        Backend backend;
        static bool CertOK(X509Certificate2 cert, string purpose) {
            if(cert.NotBefore.ToUniversalTime()>DateTime.UtcNow || cert.NotAfter.ToUniversalTime()<=DateTime.UtcNow) return false;
            foreach(X509Extension ext in cert.Extensions) {
                var eku=ext as X509EnhancedKeyUsageExtension;
                if (eku!=null) foreach(System.Security.Cryptography.Oid oid in eku.EnhancedKeyUsages)
                    if(oid.Value==purpose) return true;
            }
            return false;
        }
        static X509Certificate2 ServerCert(string pin) {
            using(var store=new X509Store(StoreName.My,StoreLocation.CurrentUser)) {
                store.Open(OpenFlags.ReadOnly|OpenFlags.OpenExistingOnly);
                foreach(var cert in store.Certificates) {
                    if(Wire.Hash(cert.RawData)!=pin) continue;
                    Wire.Require(cert.HasPrivateKey && CertOK(cert,"1.3.6.1.5.5.7.3.1"),"SERVER_CERT_INVALID");
                    return cert;
                }
            }
            throw new Rejected("SERVER_CERT_MISSING");
        }
        internal static void CheckPlatform(bool x64,Version os,int release) {
            Wire.Require(x64 && os>=new Version(6,1,7601),"WINDOWS_7_SP1_X64_REQUIRED");
            Wire.Require(release>=528040,"DOTNET_48_REQUIRED");
        }
        internal static void ValidateOffline(Map cfg,string configFile) {
            Wire.Require(Wire.Num(cfg,"version",3)==3,"PROTOCOL_MISMATCH");
            string root=Wire.Text(cfg,"workspace"),state=Wire.Text(cfg,"state");
            foreach (string dir in new[]{root,state}) {
                Wire.Require(dir.Length>3 && dir[1]==':' && dir[2]=='\\' &&
                    Path.GetFullPath(dir).TrimEnd('\\')==dir && Directory.Exists(dir),"DIRECTORY_INVALID");
                Workspace.CheckAncestors(dir);
            }
            Func<string,string,bool> inside=(p,baseDir)=>(p+"\\").StartsWith(baseDir+"\\",StringComparison.OrdinalIgnoreCase);
            Wire.Require(!inside(root,state)&&!inside(state,root)&&!inside(configFile,root)&&!inside(configFile,state)&&
                         !inside(AppDomain.CurrentDomain.BaseDirectory,root),"DIRECTORY_OVERLAP");
#if CORE_ONLY
            Wire.Require(Wire.Object(cfg,"apps").Count==0,"GUI_PACKAGE_REQUIRED");
#endif
            foreach(string table in new[]{"programs","apps"}) {
                Map config=Wire.Object(cfg,table);
                foreach(string key in config.Keys) {
                    if(table=="apps") {
                        Wire.ValidId(key);
                        Map app=Wire.Object(config,key);
                        bool foreground=Wire.Flag(app,"allowForeground");
                        Wire.Require(!Wire.Flag(app,"allowDesktop")||foreground,"FOREGROUND_APPROVAL_REQUIRED");
                        Wire.Require(!app.ContainsKey("argumentSets"),"INVALID_ARGUMENT");
                    }
                    string exe=Commands.CheckedPath(Wire.Object(config,key));
                    Wire.Require(!inside(exe,root)&&!inside(exe,state),"PROGRAM_INVALID");
                }
            }
            string server=Wire.HashField(cfg,"serverSha256"),client=Wire.HashField(cfg,"clientSha256");
            Wire.Require(server!=client,"PIN_CONFLICT");
            if(cfg.ContainsKey("adminSha256")) {
                string admin=Wire.HashField(cfg,"adminSha256");
                Wire.Require(admin!=server&&admin!=client,"PIN_CONFLICT");
            }
            IPAddress local=IPAddress.Parse(Wire.Text(cfg,"bindAddress")), remote=IPAddress.Parse(Wire.Text(cfg,"allowedPeer"));
            foreach (var ip in new[]{local,remote}) {
                byte[] b=ip.GetAddressBytes();
                Wire.Require(b.Length==4 && (b[0]==10||(b[0]==172&&b[1]>=16&&b[1]<=31)||(b[0]==192&&b[1]==168)),
                    "PRIVATE_ADDRESS_REQUIRED");
            }
            Wire.Require(!local.Equals(remote) && Wire.Num(cfg,"port",65535)>1023);
        }
        static void RequirePrivate(string path, bool strictRead) {
            var acl = Directory.Exists(path) ? (FileSystemSecurity)Directory.GetAccessControl(path) :
                File.GetAccessControl(path);
            SecurityIdentifier user=WindowsIdentity.GetCurrent().User;
            Func<SecurityIdentifier,bool> trusted=sid=>sid.Equals(user) ||
                sid.IsWellKnown(WellKnownSidType.LocalSystemSid) ||
                sid.IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid);
            Wire.Require(trusted((SecurityIdentifier)acl.GetOwner(typeof(SecurityIdentifier))),"UNSAFE_OWNER");
            var deny=FileSystemRights.Write |
                FileSystemRights.Delete | FileSystemRights.DeleteSubdirectoriesAndFiles |
                FileSystemRights.ChangePermissions | FileSystemRights.TakeOwnership;
            if (strictRead) deny |= FileSystemRights.ReadData;
            foreach(FileSystemAccessRule rule in acl.GetAccessRules(true,true,typeof(SecurityIdentifier))) {
                if (rule.AccessControlType!=AccessControlType.Allow || (rule.FileSystemRights&deny)==0) continue;
                var sid=(SecurityIdentifier)rule.IdentityReference;
                if((rule.PropagationFlags&PropagationFlags.InheritOnly)!=0 && sid.IsWellKnown(WellKnownSidType.CreatorOwnerSid)) continue;
                Wire.Require(trusted(sid),"UNSAFE_ACL");
            }
        }
        Bridge(Map cfg,bool staging) {
            config=cfg;
            port=(int)Wire.Num(cfg,"port",65535);
            state=Wire.Text(cfg,"state");
            address=IPAddress.Parse(Wire.Text(cfg,"bindAddress"));
            peer=IPAddress.Parse(Wire.Text(cfg,"allowedPeer"));
            clientPin=Wire.HashField(cfg,"clientSha256");
            adminPin=cfg.ContainsKey("adminSha256")?Wire.HashField(cfg,"adminSha256"):"";
            int matches=NetworkInterface.GetAllNetworkInterfaces().Count(n=>n.OperationalStatus==OperationalStatus.Up &&
                n.GetIPProperties().UnicastAddresses.Any(a=>a.Address.Equals(address)));
            Wire.Require(matches==1,"ADAPTER_AMBIGUOUS");
            Wire.Require(staging || !IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners().Any(x=>
                x.Port==port&&(x.Address.Equals(address)||x.Address.Equals(IPAddress.Any))),"PORT_BUSY");
            certificate=ServerCert(Wire.HashField(cfg,"serverSha256"));
        }
        void Serve(TcpClient socket) {
            try {
                using(socket)
                using(var timer=new Timer(_=>socket.Close(),null,10000,Timeout.Infinite)) {
                    socket.ReceiveTimeout=5000;
                    socket.SendTimeout=5000;
                    Wire.Require(((IPEndPoint)socket.Client.RemoteEndPoint).Address.Equals(peer),"WRONG_PEER");
                    string fingerprint=null;
                    using(var tls=new SslStream(socket.GetStream(),false,(sender,leaf,chain,errors)=>{
                        if(leaf==null) return false;
                        using(var x=new X509Certificate2(leaf)) {
                            fingerprint=Wire.Hash(x.RawData);
                            return (fingerprint==clientPin||fingerprint==adminPin)&&CertOK(x,"1.3.6.1.5.5.7.3.2");
                        }
                    })) {
                        Wire.Require(CertOK(certificate,"1.3.6.1.5.5.7.3.1"),"SERVER_CERT_INVALID");
                        tls.AuthenticateAsServer(certificate,true,SslProtocols.Tls12,false);
                        Wire.Require(tls.IsMutuallyAuthenticated && tls.IsEncrypted && fingerprint!=null,"UNAUTHENTICATED");
                        Map req=Wire.Read(tls);
                        timer.Change(125000,Timeout.Infinite);
                        Wire.Write(tls,backend.Handle(req,fingerprint,fingerprint==adminPin));
                    }
                }
            } catch(Exception e) {
                // A framing, identity or network failure terminates this single connection.
#if TESTING
                Console.Error.WriteLine(e);
#else
                System.Diagnostics.Debug.WriteLine(e.GetType().Name);
#endif
            } finally { sockets.Release(); }
        }
        void Run() {
            using(var gate=new FileStream(Path.Combine(state,"listener.lock"),FileMode.OpenOrCreate,FileAccess.ReadWrite,FileShare.None)) {
                backend=new Backend(config);
                var server=new TcpListener(address,port);
                server.ExclusiveAddressUse=true;
                server.Start(16);
                Console.WriteLine("Listening. Awaiting authenticated health verification.");
                try {
                    for(;;) {
                        var socket=server.AcceptTcpClient();
                        if(!sockets.Wait(0)) {socket.Close();continue;}
                        ThreadPool.QueueUserWorkItem(_=>Serve(socket));
                    }
                } finally { server.Stop(); }
            }
        }
        internal static int Main(string[] args) {
            try {
                CheckPlatform(Environment.Is64BitProcess,Environment.OSVersion.Version,Convert.ToInt32(
                    Microsoft.Win32.Registry.GetValue(@"HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full","Release",0)));
                Wire.Require(args.Length==2 && (args[0]=="check"||args[0]=="check-update"||args[0]=="serve"||args[0]=="gui"),"EXPECTED_MODE_CONFIG");
                var identity=WindowsIdentity.GetCurrent();
                Wire.Require(!identity.IsSystem && !new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator),"STANDARD_ACCOUNT_REQUIRED");
                string path=Path.GetFullPath(args[1]);
                Workspace.CheckAncestors(path);
                Map cfg=Wire.Load(path);
                ValidateOffline(cfg,path);
                RequirePrivate(Wire.Text(cfg,"workspace"),false);
                RequirePrivate(Wire.Text(cfg,"state"),true);
                RequirePrivate(Path.GetDirectoryName(path),false);
                RequirePrivate(path,true);
                RequirePrivate(AppDomain.CurrentDomain.BaseDirectory,false);
                if(args[0]=="gui") new Interactive(Wire.Text(cfg,"state"),Wire.Object(cfg,"apps")).Run();
                else {
                    var host=new Bridge(cfg,args[0]=="check-update");
                    if(args[0]=="serve") host.Run();
                    else if(args[0]=="check-update") Console.WriteLine("Update preflight passed. Port, listener and peer not tested.");
                    else Console.WriteLine("Preflight passed. Listener and peer not tested.");
                }
                return 0;
            } catch(Rejected e) {Console.Error.WriteLine(e.Code);return 2;}
              catch(Exception e) {Console.Error.WriteLine(e.GetType().Name);return 1;}
        }
    }
}
