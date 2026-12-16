using System;
using System.IO;
using System.Reflection;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;

internal static class Publisher
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct FileInfo {
        public uint Size;
        [MarshalAs(UnmanagedType.LPWStr)] public string Path;
        public IntPtr Handle, Subject;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct TrustData {
        public uint Size;
        public IntPtr Policy, Client;
        public uint Ui, Revocation, Choice;
        public IntPtr File;
        public uint Action;
        public IntPtr State, Url;
        public uint Flags, Context;
        public IntPtr Settings;
    }
    [DllImport("wintrust.dll", ExactSpelling=true)]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern int WinVerifyTrust(IntPtr window, ref Guid action, ref TrustData data);

    private static bool Valid(string path, string pin)
    {
        var file = new FileInfo { Size=(uint)Marshal.SizeOf<FileInfo>(), Path=path };
        var ptr=Marshal.AllocHGlobal(Marshal.SizeOf<FileInfo>());
        Marshal.StructureToPtr(file,ptr,false);
        try {
            var action=new Guid("00AAC56B-CD44-11D0-8CC2-00C04FC295EE");
            var data=new TrustData { Size=(uint)Marshal.SizeOf<TrustData>(), Ui=2, Revocation=1,
                Choice=1, File=ptr, Flags=0x80 };
            if (WinVerifyTrust(new IntPtr(-1),ref action,ref data)!=0) return false;
#pragma warning disable SYSLIB0057
            using var signer=X509Certificate.CreateFromSignedFile(path);
#pragma warning restore SYSLIB0057
            return signer.GetCertHashString(HashAlgorithmName.SHA256).Equals(pin,StringComparison.OrdinalIgnoreCase);
        } finally {
            Marshal.DestroyStructure<FileInfo>(ptr);
            Marshal.FreeHGlobal(ptr);
        }
    }

    internal static bool Verified()
    {
        try {
            var assembly=typeof(Publisher).Assembly;
            var pin=assembly.GetCustomAttributes<AssemblyMetadataAttribute>()
                .Single(x=>x.Key=="PublisherSHA256").Value;
            return pin?.Length==64 && Environment.ProcessPath is string exe &&
                Valid(exe,pin) && Valid(assembly.Location,pin);
        } catch { return false; }
    }
}
