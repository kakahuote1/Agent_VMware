using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace AgentVMware {
    internal sealed class Workspace {
        readonly string root;
        const string StagePrefix = ".avm-";
        const long MaxSize = (long)1 << 40;
        [StructLayout(LayoutKind.Sequential)]
        struct FileInfoByHandle {
            public uint Attributes;
            public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Modified;
            public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
        }
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        static extern uint GetFinalPathNameByHandle(SafeFileHandle file, StringBuilder name, uint length, uint flags);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInfoByHandle info);
        static readonly Regex Device = new Regex(@"\A(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:[ .]|\z)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

        internal Workspace(string path) {
            root = Path.GetFullPath(path).TrimEnd('\\');
            Wire.Require(Regex.IsMatch(root, @"\A[A-Za-z]:\\") && Directory.Exists(root), "ROOT_INVALID");
            CheckAncestors(root);
        }
        static void NoLink(string path) {
            try { Wire.Require((File.GetAttributes(path) & FileAttributes.ReparsePoint)==0,"UNSAFE_PATH"); }
            catch (FileNotFoundException) {}
            catch (DirectoryNotFoundException) {}
        }
        internal static void CheckAncestors(string path) {
            for (var d = new DirectoryInfo(path); d != null; d = d.Parent) NoLink(d.FullName);
        }
        internal string Resolve(string value, bool allowRoot) {
            Wire.Require(value.StartsWith("workspace:/",StringComparison.Ordinal),"UNSAFE_PATH");
            string relative = value.Substring("workspace:/".Length);
            if (relative.Length == 0 && allowRoot) { CheckAncestors(root); return root; }
            string dest = root;
            foreach (string part in relative.Split('/')) {
                Wire.Require(part.Length > 0 && part.TrimEnd(' ','.') == part &&
                    part.IndexOfAny(Path.GetInvalidFileNameChars()) < 0 && !Device.IsMatch(part) &&
                    !part.StartsWith(StagePrefix,StringComparison.OrdinalIgnoreCase), "UNSAFE_PATH");
                dest = Path.Combine(dest,part);
            }
            dest = Path.GetFullPath(dest);
            Wire.Require(dest.StartsWith(root+"\\",StringComparison.OrdinalIgnoreCase),"UNSAFE_PATH");
            CheckAncestors(dest);
            return dest;
        }
        static FileStream Open(string path, FileMode mode, FileAccess access) {
            NoLink(path);
            var file = new FileStream(path,mode,access,access==FileAccess.Read ? FileShare.Read : FileShare.None);
            try {
                var name = new StringBuilder(1024);
                uint n = GetFinalPathNameByHandle(file.SafeFileHandle,name,(uint)name.Capacity,0);
                FileInfoByHandle info;
                Wire.Require(n>0 && n<name.Capacity &&
                    String.Equals(name.ToString(),@"\\?\"+path,StringComparison.OrdinalIgnoreCase) &&
                    GetFileInformationByHandle(file.SafeFileHandle,out info) && info.Links==1, "UNSAFE_PATH");
                return file;
            } catch { file.Dispose(); throw; }
        }
        static string Stage(string target, string owner, string transferId) {
            string suffix = Wire.Key(owner + "\n" + target + "\n" + transferId);
            string path = Path.Combine(Path.GetDirectoryName(target),StagePrefix+suffix+".part");
            NoLink(path);
            return path;
        }
        internal object Handle(string op, Map a, string owner, long until) {
            Wire.Budget(until);
            string path = Resolve(Wire.Text(a,"path"),op=="files" || op=="file.stat");
            if (op=="files") return List(path,a,until);
            if (op=="file.stat") {
                if (Directory.Exists(path)) return new {exists=true,directory=true,size=0};
                if (!File.Exists(path)) return new {exists=false,directory=false,size=0};
                using(var f = Open(path, FileMode.Open,FileAccess.Read))
                    return new {exists=true,directory=false,size=f.Length,sha256=Wire.Digest(f,until)};
            }
            if (op=="file.read") {
                long offset = Wire.Num(a,"offset",MaxSize,0);
                int size = (int)Wire.Num(a,"maxBytes",Wire.Chunk,Wire.Chunk);
                Wire.Require(size>0);
                using(var f = Open(path,FileMode.Open,FileAccess.Read)) {
                    Wire.Require(offset <= f.Length,"OFFSET_MISMATCH");
                    f.Position = offset;
                    int n = (int)Math.Min(size,f.Length-offset);
                    byte[] bytes = n==0 ? new byte[0] : Wire.ReadBytes(f,n);
                    return new {offset=offset, bytes=n,size=f.Length,base64=Convert.ToBase64String(bytes),eof=f.Position==f.Length};
                }
            }
            string stage = Stage(path,owner,Wire.Id(a,"transferId"));
            if (op=="file.pending") {
                if (!File.Exists(stage)) return new {offset=0,sha256=Wire.Key("")};
                using (var f = Open(stage,FileMode.Open,FileAccess.Read))
                    return new {offset=f.Length,sha256=Wire.Digest(f,until)};
            }
            if (op=="file.write") {
                long offset = Wire.Num(a,"offset",MaxSize);
                string text = Wire.Text(a,"base64",null,true);
                Wire.Require(text.Length <= ((Wire.Chunk+2)/3)*4, "CHUNK_LIMIT");
                byte[] bytes = Convert.FromBase64String(text);
                Wire.Require(bytes.Length<=Wire.Chunk && Convert.ToBase64String(bytes)==text, "CHUNK_LIMIT");
                Wire.Require(offset+bytes.Length <= MaxSize, "SIZE_LIMIT");
                if(a.ContainsKey("size")) {
                    long size=Wire.Num(a,"size",MaxSize);
                    Wire.Require(offset+bytes.Length<=size, "SIZE_MISMATCH");
                    Wire.Require(new DriveInfo(Path.GetPathRoot(stage)).AvailableFreeSpace >= size-offset,"INSUFFICIENT_SPACE");
                }
                using (var f = Open(stage,offset==0?FileMode.OpenOrCreate:FileMode.Open,FileAccess.ReadWrite)) {
                    Wire.Require(f.Length==offset,"OFFSET_MISMATCH");
                    f.Position=offset;
                    Wire.Budget(until);
                    f.Write(bytes,0,bytes.Length);
                    f.Flush(true);
                    return new {offset=offset,bytes=bytes.Length,nextOffset=f.Length};
                }
            }
            if (op=="file.abort") {
                if(File.Exists(stage)) File.Delete(stage);
                return new {removed=true};
            }
            Wire.Require(op=="file.commit","UNSUPPORTED");
            long total = Wire.Num(a,"size",MaxSize);
            string digest = Wire.HashField(a,"sha256");
            bool exists = File.Exists(path);
            string expected = a.ContainsKey("expectedSha256") ? Wire.HashField(a,"expectedSha256") : null;
            if (expected!=null) Wire.Require(exists,"VERSION_CONFLICT");
            else Wire.Require(!exists || Wire.Flag(a,"overwrite"), "ALREADY_EXISTS");
            using (var f = Open(stage,FileMode.Open,FileAccess.Read)) {
                Wire.Require(f.Length==total,"SIZE_MISMATCH");
                Wire.Require(Wire.Digest(f,until)==digest,"DIGEST_MISMATCH");
            }
            CheckAncestors(path);
            NoLink(stage);
            if(exists) {
                using (var old = Open(path,FileMode.Open,FileAccess.Read)) {
                    if(expected!=null) Wire.Require(Wire.Digest(old,until)==expected, "VERSION_CONFLICT");
                }
            }
            Wire.Budget(until);
            if (exists) File.Replace(stage,path,null); else File.Move(stage,path);
            using(var final = Open(path,FileMode.Open,FileAccess.Read)) {
                Wire.Require(final.Length==total,"EFFECT_UNVERIFIED");
                return new {size=final.Length,bytes=final.Length,sha256=digest};
            }
        }
        static object List(string path, Map a, long until) {
            int cursor=(int)Wire.Num(a,"cursor",Int32.MaxValue,0);
            int limit=(int)Wire.Num(a,"limit",256,64);
            Wire.Require(limit>0);
            var entries=new List<object>();
            int count=0;
            int? next=null;
            foreach (FileSystemInfo item in new DirectoryInfo(path).EnumerateFileSystemInfos()) {
                Wire.Budget(until);
                if ((item.Attributes & FileAttributes.ReparsePoint)!=0 ||
                    item.Name.StartsWith(StagePrefix,StringComparison.OrdinalIgnoreCase)) continue;
                if (count++<cursor) continue;
                if(entries.Count==limit) {next=cursor+entries.Count; break;}
                var file=item as FileInfo;
                entries.Add(new {name=item.Name,directory=file==null,size=file==null?0:file.Length});
            }
            return new {entries=entries,nextCursor=next};
        }
    }
}
