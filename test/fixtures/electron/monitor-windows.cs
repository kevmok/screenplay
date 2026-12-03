// Compile with Framework64/v4.0.30319/csc.exe /r:System.Web.Extensions.dll /out:monitor.exe.
// monitor <seconds> <app-pid> [runner-pid]. No titles, input, activation, or elevation.
// --proof briefly shows a 12x12 no-activate tool window at HWND_BOTTOM, and observes itself.
using System;
using System.IO;
using System.Text;
using System.Threading;
using System.Diagnostics;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Web.Script.Serialization;

class Monitor {
    delegate bool EnumProc(IntPtr h, IntPtr data);
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int l,t,r,b; }
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct Entry {
        public uint size,usage,pid; public IntPtr heap; public uint module,threads,ppid;
        public int priority; public uint flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] public string name;
    }
    [DllImport("kernel32.dll")] static extern IntPtr CreateToolhelp32Snapshot(uint flags,uint pid);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern bool Process32FirstW(IntPtr s,ref Entry e);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern bool Process32NextW(IntPtr s,ref Entry e);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb,IntPtr data);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out uint pid);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h,out Rect r);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h,StringBuilder b,int size);
    [DllImport("user32.dll")] static extern IntPtr MonitorFromRect(ref Rect r,uint flags);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h,int attr,out int value,int size);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern IntPtr CreateWindowEx(int ex,string cls,string title,int style,int x,int y,int w,int ht,IntPtr parent,IntPtr menu,IntPtr instance,IntPtr param);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h,IntPtr after,int x,int y,int w,int ht,uint flags);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h,int cmd);
    [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr h);
    [DllImport("winmm.dll")] static extern uint timeBeginPeriod(uint ms);
    [DllImport("winmm.dll")] static extern uint timeEndPeriod(uint ms);
    static JavaScriptSerializer json=new JavaScriptSerializer();
    static StreamWriter log;
    static volatile bool stop;
    static Dictionary<int,long> starts=new Dictionary<int,long>();
    static bool Identity(long expected,long current){return expected>0 && expected==current;}
    class Proc {
        public int pid,ppid; public string name; public long started;
    }
    static Dictionary<int,Proc> Snapshot() {
        starts.Clear();
        var all=new Dictionary<int,Proc>(); var s=CreateToolhelp32Snapshot(2,0);
        if(s==new IntPtr(-1)) throw new Exception("Process snapshot failed");
        try {
            var e=new Entry();e.size=(uint)Marshal.SizeOf(e);
            if(Process32FirstW(s,ref e)) do {
                all[(int)e.pid]=new Proc{pid=(int)e.pid,ppid=(int)e.ppid,name=e.name};
            } while(Process32NextW(s,ref e));
        } finally {CloseHandle(s);} return all;
    }
    static long Started(int pid) {
        long cached;if(starts.TryGetValue(pid,out cached))return cached;
        long value=0;try {using(var p=Process.GetProcessById(pid))value=p.StartTime.ToUniversalTime().ToFileTimeUtc();}
        catch{} starts[pid]=value;return value;
    }
    static void Tree(int root,Dictionary<int,Proc> all,Dictionary<int,Proc> known,bool announce,Func<int,long> start=null) {
        if(start==null)start=Started;
        var active=new HashSet<int>();
        foreach(var p in known.Values) if(all.ContainsKey(p.pid) && Identity(p.started,start(p.pid)))active.Add(p.pid);
        if(known.Count==0 && all.ContainsKey(root)) {
            var row=all[root];var p=new Proc{pid=row.pid,ppid=row.ppid,name=row.name,started=start(root)};
            if(p.started!=0) {known[root]=p;active.Add(root);if(announce)Write(new{eventName="process",process=p});}
        }
        bool changed;
        do {
            changed=false;
            foreach(var p in all.Values) if(!active.Contains(p.pid) && active.Contains(p.ppid)) {
                long stamp=start(p.pid);
                if(stamp==0 || stamp<known[p.ppid].started)continue;
                var tracked=new Proc{pid=p.pid,ppid=p.ppid,name=p.name,started=stamp};
                known[p.pid]=tracked;active.Add(p.pid);changed=true;
                if(announce)Write(new{eventName="process",process=tracked});
            }
        } while(changed);
    }
    static bool Same(int pid,Dictionary<int,Proc> known,Dictionary<int,Proc> all) {
        Proc p; return all.ContainsKey(pid) && known.TryGetValue(pid,out p) && Identity(p.started,Started(pid));
    }
    static string Class(IntPtr h) {var b=new StringBuilder(256);GetClassName(h,b,256);return b.ToString();}
    static void Write(object value){
        string line=json.Serialize(value);
        if(log!=null)log.WriteLine(line);
        try{Console.WriteLine(line);Console.Out.Flush();}catch(IOException){}
    }
    static void Kill(int pid) {
        try {
            using(var p=Process.Start(new ProcessStartInfo("taskkill.exe","/T /F /PID "+pid) {
                UseShellExecute=false,CreateNoWindow=true,WindowStyle=ProcessWindowStyle.Hidden,
                RedirectStandardOutput=true,RedirectStandardError=true
            })) {p.StandardOutput.ReadToEnd();p.StandardError.ReadToEnd();p.WaitForExit(5000);}
        }catch(Exception e){Write(new{eventName="kill-error",pid=pid,error=e.Message});}
    }
    public static int Main(string[] args) {
        if(args.Length==1 && args[0]=="--self-test") {
            var all=new Dictionary<int,Proc>{{100,new Proc{pid=100,name="runner"}},{101,new Proc{pid=101,ppid=100,name="app"}}};
            var one=new Dictionary<int,Proc>();var two=new Dictionary<int,Proc>();
            Func<int,long> alive=p=>p==100?1000:1001;
            Tree(100,all,one,false,alive);Tree(100,all,two,false,alive);
            Tree(100,all,two,false,p=>p==100?1000:0);
            if(Identity(0,0)||!Identity(1001,1001)||Identity(1001,1002)||one[101].started!=1001||all[101].started!=0)throw new Exception("Process identity self-test failed");
            Write(new{eventName="self-test",identity=true,snapshotIsolation=true});return 0;
        }
        var output=Environment.GetEnvironmentVariable("SCREENPLAY_MONITOR_OUTPUT");
        if(!String.IsNullOrEmpty(output))log=new StreamWriter(output,false,new UTF8Encoding(false)){AutoFlush=true};
        bool proof=args.Length==1 && args[0]=="--proof";
        double seconds=proof?0.8:Double.Parse(args[0],System.Globalization.CultureInfo.InvariantCulture);
        int root=proof?Process.GetCurrentProcess().Id:Int32.Parse(args[1]);
        int runner=args.Length>2?Int32.Parse(args[2]):0;
        if(root<=1 || (runner!=0 && runner<=1))return 2;
        var known=new Dictionary<int,Proc>();var runners=new Dictionary<int,Proc>();
        var consolesAtStart=new HashSet<long>();var initial=Snapshot();
        EnumWindows((h,d)=>{consolesAtStart.Add(h.ToInt64());return true;},IntPtr.Zero);
        Tree(root,initial,known,true); if(runner>1)Tree(runner,initial,runners,false);
        if(!known.ContainsKey(root)) {Write(new{eventName="error",error="Root process missing"});return 2;}
        IntPtr window=IntPtr.Zero;
        if(proof) {
            window=CreateWindowEx(0x08000080,"STATIC","",unchecked((int)0x80000000),2,2,12,12,IntPtr.Zero,IntPtr.Zero,IntPtr.Zero,IntPtr.Zero);
            if(window==IntPtr.Zero)throw new Exception("Proof window creation failed");
            SetWindowPos(window,new IntPtr(1),2,2,12,12,0x10);
        }
        new Thread(()=>{try{Console.ReadLine();stop=true;}catch{}}){IsBackground=true}.Start();
        timeBeginPeriod(1);var timer=Stopwatch.StartNew();long next=0,frequency=Stopwatch.Frequency;
        int count=0,previous=-1;bool fired=false,sawProof=false;long maxGap=0,last=0;
        Write(new{eventName="ready",pid=root,hz=200});
        var ready=Environment.GetEnvironmentVariable("SCREENPLAY_MONITOR_READY");
        if(!String.IsNullOrEmpty(ready))File.WriteAllText(ready,root.ToString());
        try {
            while(!stop && timer.Elapsed.TotalSeconds<seconds) {
                long now=timer.ElapsedTicks;if(count>0)maxGap=Math.Max(maxGap,now-last);last=now;
                if(proof && timer.ElapsedMilliseconds>=200 && timer.ElapsedMilliseconds<450) {
                    ShowWindow(window,4);SetWindowPos(window,new IntPtr(1),2,2,12,12,0x10);
                } else if(proof)ShowWindow(window,0);
                var all=Snapshot();Tree(root,all,known,true);if(runner>1)Tree(runner,all,runners,false);
                var tree=new List<int>();foreach(var p in known.Values)if(Same(p.pid,known,all))tree.Add(p.pid);
                uint front;var fg=GetForegroundWindow();GetWindowThreadProcessId(fg,out front);
                var windows=new List<object>();var consoles=new List<object>();
                EnumWindows((h,d)=>{
                    uint owner;GetWindowThreadProcessId(h,out owner);
                    bool app=tree.Contains((int)owner);Proc p;bool console=all.TryGetValue((int)owner,out p) &&
                        (String.Equals(p.name,"conhost.exe",StringComparison.OrdinalIgnoreCase)||String.Equals(p.name,"OpenConsole.exe",StringComparison.OrdinalIgnoreCase)) &&
                        !consolesAtStart.Contains(h.ToInt64()) && (Same(p.ppid,known,all)||Same(p.ppid,runners,all));
                    if(!app && !console)return true;
                    Rect r;int cloaked;
                    if(!IsWindowVisible(h)||!GetWindowRect(h,out r)||r.r<=r.l||r.b<=r.t||MonitorFromRect(ref r,0)==IntPtr.Zero)return true;
                    if(DwmGetWindowAttribute(h,14,out cloaked,4)!=0 || cloaked!=0)return true;
                    var row=new{pid=owner,className=Class(h),rect=new[]{r.l,r.t,r.r,r.b}};
                    if(app)windows.Add(row);if(console)consoles.Add(row);return true;
                },IntPtr.Zero);
                if((int)front!=previous) {Write(new{ @event="activate",pid=front,processName=all.ContainsKey((int)front)?all[(int)front].name:"",className=Class(fg)});previous=(int)front;}
                bool violation=windows.Count>0||consoles.Count>0||tree.Contains((int)front);
                Write(new{ms=timer.Elapsed.TotalMilliseconds,front=front,tree=tree,electronWindows=windows,consoleWindows=consoles,violation=violation});count++;
                if(proof && windows.Count>0)sawProof=true;
                if(violation && !proof) {
                    fired=true;starts.Clear();
                    Proc rootInfo;if(known.TryGetValue(root,out rootInfo) && Identity(rootInfo.started,Started(root)))Kill(root);
                    starts.Clear();foreach(var p in known.Values)if(Identity(p.started,Started(p.pid)))Kill(p.pid);
                    Write(new{eventName="fired",pid=root});break;
                }
                next+=frequency/200;long left=next-timer.ElapsedTicks;
                if(left>frequency/1000)Thread.Sleep(Math.Max(0,(int)(left*1000/frequency)-1));
                while(timer.ElapsedTicks<next)Thread.SpinWait(40);
                if(timer.ElapsedTicks-next>frequency/20)next=timer.ElapsedTicks;
            }
        } finally {
            if(window!=IntPtr.Zero)DestroyWindow(window);timeEndPeriod(1);
            // Ending supervision must never leave an app running without a watchdog.
            if(!proof) {
                starts.Clear();foreach(var p in known.Values)if(Identity(p.started,Started(p.pid)))Kill(p.pid);
            }
            starts.Clear();var survivors=new List<int>();foreach(var p in known.Values)if(Identity(p.started,Started(p.pid)))survivors.Add(p.pid);
            Write(new{eventName="summary",samples=count,elapsedMs=timer.Elapsed.TotalMilliseconds,maxGapMs=maxGap*1000.0/frequency,fired=fired,proofSeen=sawProof,processes=known.Values,survivors=survivors});
            if(log!=null)log.Dispose();
        }
        return fired || (proof&&!sawProof)?1:0;
    }
}
