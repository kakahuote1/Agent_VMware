using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace AgentVMware {
    internal sealed class Rejected : Exception {
        internal readonly string Code;
        internal readonly object Result;
        internal Rejected(string code, object result = null) : base(code) { Code = code; Result = result; }
    }

    internal static class Wire {
        internal const int MaxFrame = 1024 * 1024;
        internal const int Chunk = 256 * 1024;
        internal static readonly Encoding Utf8 = new UTF8Encoding(false, true);
        internal static readonly DateTime Epoch = new DateTime(1970,1,1,0,0,0,DateTimeKind.Utc);
        internal static long Now { get { return (DateTime.UtcNow.Ticks - Epoch.Ticks) / TimeSpan.TicksPerMillisecond; } }
        internal static int Budget(long until) {
            long left = until - Now;
            Require(left > 0, "REQUEST_EXPIRED");
            Require(left <= 120000, "DEADLINE_INVALID");
            return (int)left;
        }
        internal static void Require(bool ok, string code = "INVALID_ARGUMENT") {
            if (!ok) throw new Rejected(code);
        }
        internal static string Text(Map obj, string key, string fallback = null, bool empty = false) {
            object value;
            if (!obj.TryGetValue(key, out value) && fallback != null) return fallback;
            string s = value as string;
            Require(s != null && (empty || s.Length != 0) && s.IndexOf('\0') < 0);
            return s;
        }
        internal static string Id(Map obj, string key) {
            string value = Text(obj,key);
            ValidId(value);
            return value;
        }
        internal static void ValidId(string value) {
            Require(Regex.IsMatch(value, @"\A[a-zA-Z0-9_-]{1,80}\z"));
        }
        internal static string HashField(Map obj, string key) {
            string value = Text(obj,key).ToLowerInvariant();
            Require(Regex.IsMatch(value, @"\A[0-9a-f]{64}\z"));
            return value;
        }
        internal static long Num(Map obj, string key, long max, long fallback = -1) {
            object value;
            if (!obj.TryGetValue(key,out value) && fallback != -1) return fallback;
            Require(value is int || value is long);
            long n = Convert.ToInt64(value);
            Require(n >= 0 && n <= max);
            return n;
        }
        internal static bool Flag(Map obj, string key) {
            object value;
            if (!obj.TryGetValue(key, out value)) return false;
            Require(value is bool);
            return (bool)value;
        }
        internal static Map Object(Map obj, string key) {
            object value;
            Require(obj.TryGetValue(key,out value) && value is Map);
            return (Map)value;
        }
        internal static string[] Strings(Map obj, string key) {
            object value;
            if (!obj.TryGetValue(key, out value)) return new string[0];
            IList array = value as IList;
            Require(array != null && array.Count <= 128);
            string[] strings = new string[array.Count];
            for (int i = 0; i < array.Count; i++) {
                string item = array[i] as string;
                Require(item != null && !item.Contains("\0"));
                strings[i] = item;
            }
            return strings;
        }
        internal static JavaScriptSerializer Serializer() {
            return new JavaScriptSerializer { RecursionLimit = 32, MaxJsonLength = MaxFrame };
        }
        internal static string Json(object value) { return Serializer().Serialize(value); }
        internal static Map Parse(string json) {
            Map obj = Serializer().DeserializeObject(json) as Map;
            Require(obj != null, "BAD_JSON");
            return obj;
        }
        internal static byte[] ReadBytes(Stream stream, int length) {
            Require(length > 0 && length <= MaxFrame, "FRAME_LIMIT");
            byte[] buffer = new byte[length];
            for (int pos = 0; pos < length; ) {
                int n = stream.Read(buffer, pos, length - pos);
                Require(n > 0, "SHORT_FRAME");
                pos += n;
            }
            return buffer;
        }
        internal static Map Read(Stream stream) {
            byte[] b = ReadBytes(stream, 4);
            int n = (b[0]<<24) | (b[1]<<16) | (b[2]<<8) | b[3];
            return Parse(Utf8.GetString(ReadBytes(stream, n)));
        }
        internal static void Write(Stream stream, object value) {
            byte[] b = Utf8.GetBytes(Json(value));
            int n = b.Length;
            Require(n <= MaxFrame,"FRAME_LIMIT");
            stream.Write(new byte[] { (byte)(n>>24), (byte)(n>>16), (byte)(n>>8), (byte)n },0,4);
            stream.Write(b,0,n);
            stream.Flush();
        }
        internal static string Hex(byte[] bytes) { return BitConverter.ToString(bytes).Replace("-","").ToLowerInvariant(); }
        internal static string Hash(byte[] bytes) { using (var sha = SHA256.Create()) return Hex(sha.ComputeHash(bytes)); }
        internal static string Key(string text) { return Hash(Utf8.GetBytes(text)); }
        internal static string Digest(Stream file, long until) {
            using (var sha = SHA256.Create()) {
                byte[] block = new byte[Chunk];
                for (;;) {
                    Budget(until);
                    int n = file.Read(block, 0, block.Length);
                    if (n == 0) break;
                    sha.TransformBlock(block, 0, n, null, 0);
                }
                sha.TransformFinalBlock(new byte[0],0,0);
                return Hex(sha.Hash);
            }
        }
        internal static void Publish(string path, object value, bool replace) {
            string tmp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
            byte[] buf = Utf8.GetBytes(Json(value));
            Require(buf.Length <= MaxFrame, "FRAME_LIMIT");
            try {
                using (var file = new FileStream(tmp,FileMode.CreateNew,FileAccess.Write,FileShare.None)) {
                    file.Write(buf,0,buf.Length);
                    file.Flush(true);
                }
                if (replace && File.Exists(path)) File.Replace(tmp,path,null);
                else File.Move(tmp,path);
            } finally { if (File.Exists(tmp)) File.Delete(tmp); }
        }
        internal static Map Load(string path) {
            using (var f = new FileStream(path,FileMode.Open,FileAccess.Read,FileShare.Read|FileShare.Delete)) {
                Require(f.Length <= MaxFrame, "FRAME_LIMIT");
                return Parse(Utf8.GetString(ReadBytes(f,(int)f.Length)).TrimStart('\uFEFF'));
            }
        }
        internal static object Reply(string id, object data) {
            return new {v=3,id=id,ok=true,result=data};
        }
        internal static object Failure(string id, string code, object data = null) {
            return new { v=3,id=id,ok=false,code=code,message=code,result=data ?? new {} };
        }
    }
}
