// Looma Desk Windows sandbox helper.
//
// Runs one command inside an AppContainer: the process gets its own package
// identity, cannot read the user's profile (app data, database, sealed
// credentials), and can write only the working directory it is granted.
// Network capabilities are granted because most tool servers exist to call an
// API; the boundary being enforced is the filesystem, matching the Linux and
// macOS sandboxes.
//
// The grant is deliberately narrow, and this helper enforces that itself
// rather than trusting the caller: the workdir must not be the temp
// directory, the user profile, an ancestor of either, or a drive root
// (granting any of those would hand the child every other program's
// temporary files or the whole profile), and the rights granted are Modify,
// not FullControl, so the child cannot rewrite ACLs. The AppContainer
// profile is per owner (--profile), so a grant made for one server or plugin
// does not become a grant for every sandboxed child.
//
// Usage: sandbox-helper.exe --workdir <dir> [--profile <name>] [--read <file> ...] -- <command> [args...]
//
// The child's stdio is this process's stdio, so the host's pipes pass through.
// The child is placed in a job object with KILL_ON_JOB_CLOSE: when the host
// kills this helper, the whole tree dies with it.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

internal static class Program
{
    private const uint PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES = 0x00020009;
    private const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
    private const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    private const int STD_INPUT_HANDLE = -10;
    private const int STD_OUTPUT_HANDLE = -11;
    private const int STD_ERROR_HANDLE = -12;
    private const uint JobObjectExtendedLimitInformation = 9;
    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
    private const uint INFINITE = 0xFFFFFFFF;

    [StructLayout(LayoutKind.Sequential)]
    private struct SECURITY_CAPABILITIES
    {
        public IntPtr AppContainerSid;
        public IntPtr Capabilities;
        public uint CapabilityCount;
        public uint Reserved;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SID_AND_ATTRIBUTES
    {
        public IntPtr Sid;
        public uint Attributes;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFO
    {
        public uint cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public uint dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars;
        public uint dwFillAttribute;
        public uint dwFlags;
        public ushort wShowWindow;
        public ushort cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct STARTUPINFOEX
    {
        public STARTUPINFO StartupInfo;
        public IntPtr lpAttributeList;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public uint dwProcessId;
        public uint dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS
    {
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
        public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern int CreateAppContainerProfile(
        string pszAppContainerName, string pszDisplayName, string pszDescription,
        IntPtr pCapabilities, uint dwCapabilityCount, out IntPtr ppSidAppContainerSid);

    [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern int DeriveAppContainerSidFromAppContainerName(
        string pszAppContainerName, out IntPtr ppSidAppContainerSid);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool ConvertStringSidToSid(string StringSid, out IntPtr Sid);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern IntPtr GetLengthSid(IntPtr pSid);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(
        IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(
        IntPtr lpAttributeList, uint dwFlags, IntPtr Attribute, IntPtr lpValue,
        IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcess(
        string lpApplicationName, StringBuilder lpCommandLine,
        IntPtr lpProcessAttributes, IntPtr lpThreadAttributes,
        bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment,
        string lpCurrentDirectory, ref STARTUPINFOEX lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int nStdHandle);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(
        IntPtr hJob, uint JobObjectInfoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    private static int Fail(string message)
    {
        Console.Error.WriteLine("sandbox-helper: " + message);
        return 1;
    }

    private static string Quote(string arg)
    {
        if (arg.Length > 0 && arg.IndexOfAny(new[] { ' ', '\t', '"' }) < 0) return arg;
        var sb = new StringBuilder();
        sb.Append('"');
        int backslashes = 0;
        foreach (char c in arg)
        {
            if (c == '\\') { backslashes++; continue; }
            if (c == '"') sb.Append('\\', backslashes * 2 + 1);
            else sb.Append('\\', backslashes);
            backslashes = 0;
            sb.Append(c);
        }
        sb.Append('\\', backslashes * 2);
        sb.Append('"');
        return sb.ToString();
    }

    private static void Grant(string path, SecurityIdentifier sid, FileSystemRights rights, bool directory)
    {
        if (directory)
        {
            var info = new DirectoryInfo(path);
            DirectorySecurity acl = info.GetAccessControl();
            acl.AddAccessRule(new FileSystemAccessRule(
                sid, rights,
                InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                PropagationFlags.None, AccessControlType.Allow));
            info.SetAccessControl(acl);
        }
        else
        {
            var info = new FileInfo(path);
            FileSecurity acl = info.GetAccessControl();
            acl.AddAccessRule(new FileSystemAccessRule(sid, rights, AccessControlType.Allow));
            info.SetAccessControl(acl);
        }
    }

    private static string NormaliseDir(string path)
    {
        string full = Path.GetFullPath(path);
        string root = Path.GetPathRoot(full);
        if (full.Length > root.Length)
            full = full.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        return full;
    }

    private static bool IsSameOrAncestor(string candidate, string path)
    {
        if (string.Equals(candidate, path, StringComparison.OrdinalIgnoreCase)) return true;
        return path.StartsWith(candidate + Path.DirectorySeparatorChar,
            StringComparison.OrdinalIgnoreCase);
    }

    // A workdir that would defeat the sandbox if granted: a drive root, the
    // temp directory or the user profile, or an ancestor of either. The host
    // already refuses these and gives a child with no declared workdir a
    // private subdirectory of temp; refusing again here means a caller bug
    // cannot silently re-open the shared temp area.
    //
    // Path.GetTempPath() cannot be the only temp check: the host redirects
    // TEMP/TMP into the child's workdir, so the environment this helper
    // inherits names the workdir itself as "temp" and comparing against it
    // would refuse every legitimate spawn. The known temp locations are
    // therefore derived from the profile and Windows directories, which the
    // environment does not move; the environment temp is only consulted when
    // it names somewhere other than the workdir (a custom TEMP the host has
    // not redirected).
    private static bool IsBroadWorkdir(string workdir)
    {
        string work = NormaliseDir(workdir);
        if (string.Equals(work, Path.GetPathRoot(work), StringComparison.OrdinalIgnoreCase))
            return true;
        string profile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        if (!string.IsNullOrEmpty(profile) && IsSameOrAncestor(work, NormaliseDir(profile)))
            return true;
        string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        if (!string.IsNullOrEmpty(localAppData)
            && IsSameOrAncestor(work, NormaliseDir(Path.Combine(localAppData, "Temp"))))
            return true;
        string windows = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
        if (!string.IsNullOrEmpty(windows)
            && IsSameOrAncestor(work, NormaliseDir(Path.Combine(windows, "Temp"))))
            return true;
        string envTemp = NormaliseDir(Path.GetTempPath());
        if (!string.Equals(envTemp, work, StringComparison.OrdinalIgnoreCase)
            && IsSameOrAncestor(work, envTemp))
            return true;
        return false;
    }

    private static bool IsValidProfileName(string name)
    {
        if (string.IsNullOrEmpty(name) || name.Length > 64) return false;
        foreach (char c in name)
        {
            bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
                || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-';
            if (!ok) return false;
        }
        return true;
    }

    private static int Main(string[] args)
    {
        string workdir = null;
        string profileName = "LoomaDesk.SandboxedChild";
        var readable = new List<string>();
        int separator = -1;
        for (int i = 0; i < args.Length; i++)
        {
            if (args[i] == "--") { separator = i; break; }
            if (args[i] == "--workdir" && i + 1 < args.Length) workdir = args[++i];
            else if (args[i] == "--profile" && i + 1 < args.Length) profileName = args[++i];
            else if (args[i] == "--read" && i + 1 < args.Length) readable.Add(args[++i]);
            else return Fail("unknown argument: " + args[i]);
        }
        if (workdir == null || separator < 0 || separator + 1 >= args.Length)
            return Fail("usage: sandbox-helper --workdir <dir> [--profile <name>] [--read <file> ...] -- <command> [args...]");
        if (!Directory.Exists(workdir)) return Fail("workdir does not exist: " + workdir);
        if (IsBroadWorkdir(workdir))
            return Fail("workdir is the temp directory, the user profile, or above one of them; "
                + "refusing to grant it to a sandboxed child: " + workdir);
        if (!IsValidProfileName(profileName))
            return Fail("invalid sandbox profile name: " + profileName);

        // One stable profile per owner (server or plugin); capabilities are
        // per-process. A single shared profile would share one SID, and with
        // it every ACL grant ever made for any sandboxed child.
        IntPtr containerSid;
        int hr = CreateAppContainerProfile(
            profileName, "Looma Desk sandboxed child",
            "Runs a plugin or MCP server without profile access",
            IntPtr.Zero, 0, out containerSid);
        if (hr < 0)
        {
            // ERROR_ALREADY_EXISTS surfaces as an HRESULT; derive the SID instead.
            hr = DeriveAppContainerSidFromAppContainerName(profileName, out containerSid);
            if (hr < 0) return Fail("cannot create AppContainer profile (HRESULT 0x" + hr.ToString("X8") + ")");
        }

        var sid = new SecurityIdentifier(containerSid);
        try
        {
            // Modify, not FullControl: the child may use its directory but may
            // not rewrite its ACL or take ownership of it.
            Grant(workdir, sid, FileSystemRights.Modify | FileSystemRights.Synchronize, true);
            foreach (string file in readable)
            {
                if (File.Exists(file)) Grant(file, sid, FileSystemRights.ReadAndExecute, false);
            }
        }
        catch (Exception e)
        {
            return Fail("cannot grant the sandbox access to its working directory: " + e.Message);
        }

        // internetClient + internetClientServer: network stays available, as on
        // the other platforms; the profile filesystem is the boundary.
        string[] capabilitySids = { "S-1-15-3-1", "S-1-15-3-2" };
        var capabilities = new SID_AND_ATTRIBUTES[capabilitySids.Length];
        for (int i = 0; i < capabilitySids.Length; i++)
        {
            IntPtr capSid;
            if (!ConvertStringSidToSid(capabilitySids[i], out capSid))
                return Fail("cannot build capability SID " + capabilitySids[i]);
            capabilities[i].Sid = capSid;
            capabilities[i].Attributes = 0x4; // SE_GROUP_ENABLED
        }

        IntPtr capabilitiesPtr = Marshal.AllocHGlobal(
            Marshal.SizeOf(typeof(SID_AND_ATTRIBUTES)) * capabilities.Length);
        for (int i = 0; i < capabilities.Length; i++)
        {
            Marshal.StructureToPtr(capabilities[i],
                IntPtr.Add(capabilitiesPtr, i * Marshal.SizeOf(typeof(SID_AND_ATTRIBUTES))), false);
        }

        var securityCapabilities = new SECURITY_CAPABILITIES
        {
            AppContainerSid = containerSid,
            Capabilities = capabilitiesPtr,
            CapabilityCount = (uint)capabilities.Length,
            Reserved = 0,
        };
        IntPtr securityCapabilitiesPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(SECURITY_CAPABILITIES)));
        Marshal.StructureToPtr(securityCapabilities, securityCapabilitiesPtr, false);

        IntPtr attributeSize = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref attributeSize);
        IntPtr attributeList = Marshal.AllocHGlobal(attributeSize);
        if (!InitializeProcThreadAttributeList(attributeList, 1, 0, ref attributeSize))
            return Fail("InitializeProcThreadAttributeList failed: " + new Win32Exception().Message);
        if (!UpdateProcThreadAttribute(
                attributeList, 0,
                new IntPtr(unchecked((int)PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES)),
                securityCapabilitiesPtr,
                new IntPtr(Marshal.SizeOf(typeof(SECURITY_CAPABILITIES))),
                IntPtr.Zero, IntPtr.Zero))
            return Fail("UpdateProcThreadAttribute failed: " + new Win32Exception().Message);

        // The child's scratch space is its granted directory, whatever the
        // inherited environment said: CreateProcess below inherits this
        // process's environment, so point the temp variables at the workdir
        // here as well as in the host.
        Environment.SetEnvironmentVariable("TEMP", workdir);
        Environment.SetEnvironmentVariable("TMP", workdir);
        Environment.SetEnvironmentVariable("TMPDIR", workdir);

        var commandLine = new StringBuilder();
        for (int i = separator + 1; i < args.Length; i++)
        {
            if (i > separator + 1) commandLine.Append(' ');
            commandLine.Append(Quote(args[i]));
        }

        var startup = new STARTUPINFOEX();
        startup.StartupInfo.cb = (uint)Marshal.SizeOf(typeof(STARTUPINFOEX));
        startup.StartupInfo.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
        startup.StartupInfo.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
        startup.StartupInfo.hStdError = GetStdHandle(STD_ERROR_HANDLE);
        startup.StartupInfo.dwFlags = 0x100; // STARTF_USESTDHANDLES
        startup.lpAttributeList = attributeList;

        PROCESS_INFORMATION process;
        bool created = CreateProcess(
            null, commandLine, IntPtr.Zero, IntPtr.Zero, true,
            EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
            IntPtr.Zero, workdir, ref startup, out process);
        DeleteProcThreadAttributeList(attributeList);
        if (!created)
            return Fail("cannot start the sandboxed command: " + new Win32Exception().Message);

        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job != IntPtr.Zero)
        {
            var limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            IntPtr limitsPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)));
            Marshal.StructureToPtr(limits, limitsPtr, false);
            SetInformationJobObject(job, JobObjectExtendedLimitInformation, limitsPtr,
                (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)));
            AssignProcessToJobObject(job, process.hProcess);
        }

        CloseHandle(process.hThread);
        WaitForSingleObject(process.hProcess, INFINITE);
        uint exitCode;
        GetExitCodeProcess(process.hProcess, out exitCode);
        CloseHandle(process.hProcess);
        if (job != IntPtr.Zero) CloseHandle(job);
        return unchecked((int)exitCode);
    }
}
