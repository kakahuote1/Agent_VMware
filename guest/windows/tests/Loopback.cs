// Compiled into the test harness only, never included in the published service.
using System;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Security.Cryptography.X509Certificates;
using System.Threading;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace AgentVMware {
    internal sealed partial class Bridge {
        Bridge(Map cfg,string certFile) {
            config=cfg;
            state=Wire.Text(cfg,"state");
            address=peer=IPAddress.Loopback;
            clientPin=Wire.HashField(cfg,"clientSha256");
            adminPin="";
            // Schannel requires a provider-backed key. Only a fresh disposable fixture
            // PFX is loaded, with automatic key deletion and no certificate store import.
            certificate=new X509Certificate2(certFile,"",X509KeyStorageFlags.UserKeySet);
            backend=new Backend(cfg);
        }
        internal static void Loopback(Map cfg,string certFile) {
            var bridge=new Bridge(cfg,certFile);
            string keyFile;
            using(var key=bridge.certificate.GetRSAPrivateKey()) {
                var capi=key as RSACryptoServiceProvider;
                string crypto=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),"Microsoft","Crypto");
                if(capi!=null) keyFile=Path.Combine(crypto,"RSA",WindowsIdentity.GetCurrent().User.Value,capi.CspKeyContainerInfo.UniqueKeyContainerName);
                else keyFile=Path.Combine(crypto,"Keys",((RSACng)key).Key.UniqueName);
            }
            var listener=new TcpListener(IPAddress.Loopback,0);
            listener.Start();
            try {
                Console.WriteLine(((IPEndPoint)listener.LocalEndpoint).Port);
                Console.Out.Flush();
                ThreadPool.QueueUserWorkItem(_=>{Console.ReadLine();listener.Stop();});
                for (;;) {
                    var client=listener.AcceptTcpClient();
                    bridge.sockets.Wait();
                    ThreadPool.QueueUserWorkItem(_=>bridge.Serve(client));
                }
            } catch (SocketException) {
                // Closing the command stream interrupts the outstanding accept.
            } catch (InvalidOperationException) {
                // The accept can also begin after the local stop signal.
            } finally {
                listener.Stop();
                for (int i=0;i<12;i++) bridge.sockets.Wait(1200);
                bridge.certificate.Dispose();
                GC.Collect();
                GC.WaitForPendingFinalizers();
                Wire.Require(!File.Exists(keyFile),"TEST_KEY_NOT_RELEASED");
            }
        }
    }
}
