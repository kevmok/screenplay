// Compile with .NET Framework csc.exe; this fixture never activates or injects input.
using System; using System.IO; using System.Text; using System.Threading; using System.Diagnostics;
using System.Collections.Generic; using System.Runtime.InteropServices; using System.Windows.Forms;
using System.Drawing; using System.Web.Script.Serialization;
using System.Windows.Automation; using System.Windows.Automation.Provider;

[ComVisible(true)]
class RangeTrackBar : TrackBar, IRawElementProviderSimple, IRangeValueProvider {
    protected override void WndProc(ref Message m) {
        if(m.Msg==0x003d && m.LParam.ToInt64()==AutomationInteropProvider.RootObjectId) {
            m.Result=AutomationInteropProvider.ReturnRawElementProvider(Handle,m.WParam,m.LParam,this);return;
        } base.WndProc(ref m);
    }
    public ProviderOptions ProviderOptions {get{return ProviderOptions.ServerSideProvider;}}
    public IRawElementProviderSimple HostRawElementProvider {get{return AutomationInteropProvider.HostProviderFromHandle(Handle);}}
    public object GetPatternProvider(int id){return id==RangeValuePatternIdentifiers.Pattern.Id ? this : null;}
    public object GetPropertyValue(int id){
        if(id==AutomationElementIdentifiers.ControlTypeProperty.Id)return ControlType.Slider.Id;
        if(id==AutomationElementIdentifiers.NameProperty.Id)return "Intensity";
        if(id==AutomationElementIdentifiers.AutomationIdProperty.Id)return "Intensity";
        if(id==AutomationElementIdentifiers.IsEnabledProperty.Id)return true;
        return null;
    }
    T Read<T>(Func<T> f){return InvokeRequired?(T)Invoke(f):f();}
    double IRangeValueProvider.Value {get{return Read(()=> (double)Value);}}
    double IRangeValueProvider.Minimum {get{return Minimum;}}
    double IRangeValueProvider.Maximum {get{return Maximum;}}
    double IRangeValueProvider.SmallChange {get{return SmallChange;}}
    double IRangeValueProvider.LargeChange {get{return LargeChange;}}
    bool IRangeValueProvider.IsReadOnly {get{return false;}}
    void IRangeValueProvider.SetValue(double value){
        if(InvokeRequired){Invoke((Action)(()=>{Value=(int)value;Invalidate();}));}else{Value=(int)value;Invalidate();}
    }
}

// Double-buffered so a capture never sees the panel cleared but not yet drawn. Unbuffered, WGC
// delivered some of those frames, and they counted towards the frame rate.
class ArtPanel : Panel { public ArtPanel(){DoubleBuffered=true;} }
class SafeForm : Form {
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams { get { var p=base.CreateParams; p.ExStyle |= 0x08000000 | 0x80; return p; } }
}
class Harness {
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int l,t,r,b; }
    [StructLayout(LayoutKind.Sequential)] struct Gui { public int size; public uint flags; public IntPtr active,focus,capture,menu,move,caret; public Rect rect; }
    [DllImport("user32.dll")] static extern bool GetCursorPos(out Point p);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out uint pid);
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread,ref Gui g);
    [DllImport("user32.dll")] static extern bool GetLastInputInfo(uint[] info);
    [DllImport("user32.dll")] static extern IntPtr GetTopWindow(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h,uint command);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h,IntPtr after,int x,int y,int w,int ht,uint flags);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h,out Rect r);
    [DllImport("winmm.dll")] static extern uint timeBeginPeriod(uint value);
    [DllImport("winmm.dll")] static extern uint timeEndPeriod(uint value);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    static JavaScriptSerializer json=new JavaScriptSerializer();
    static volatile bool running=true; static long coverHwnd; static long[] targets=new long[0]; static uint[] targetPids=new uint[0];
    static string focusedElement="unavailable";
    static void ReadFocused(object sender,AutomationFocusChangedEventArgs args) {
        try { var e=sender as AutomationElement; if(e==null)e=AutomationElement.FocusedElement;
            focusedElement=e==null?"none":String.Join("|",e.GetRuntimeId());
        }catch{focusedElement="unavailable";}
    }
    static SafeForm fixture,cover; static Thread ui,monitor;
    static string root;
    static void Monitor() {
        timeBeginPeriod(1); var timer=Stopwatch.StartNew(); long next=0; long frequency=Stopwatch.Frequency;
        using(var output=new StreamWriter(Path.Combine(root,"samples.csv"),false,new UTF8Encoding(false))) {
            output.WriteLine("ms,qpc,x,y,foreground,foreground_pid,focus,last_input,cover,targets_above_cover,ranks,visible_targets,uia_focus,cover_rank");
            int count=0;
            while(running) {
                Point p; GetCursorPos(out p); var fg=GetForegroundWindow(); uint pid; uint tid=GetWindowThreadProcessId(fg,out pid);
                var g=new Gui(); g.size=Marshal.SizeOf(g); GetGUIThreadInfo(tid,ref g); uint[] last={8,0};GetLastInputInfo(last);
                var above=new List<long>(); var ranks=new List<string>(); var visible=new List<long>(); int rank=0, coverRank=-1;
                var current=targets; long currentCover=coverHwnd;
                for(var h=GetTopWindow(IntPtr.Zero);h!=IntPtr.Zero;h=GetWindow(h,2)) {
                    long id=h.ToInt64(); if(id==currentCover)coverRank=rank;
                    uint wp;GetWindowThreadProcessId(h,out wp);
                    if(id!=currentCover && (Array.IndexOf(current,id)>=0 || Array.IndexOf(targetPids,wp)>=0)) { ranks.Add(id+":"+rank); if(IsWindowVisible(h)){visible.Add(id);if(coverRank<0)above.Add(id);} }
                    rank++;
                }
                // Above means met before the cover. With no cover in the stack, before launch or at
                // teardown when it closes first, every target would count, so none does.
                if(coverRank<0)above.Clear();
                output.WriteLine(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()+","+timer.ElapsedTicks+","+p.X+","+p.Y+","+fg.ToInt64()+","+pid+","+g.focus.ToInt64()+","+last[1]+","+currentCover+","+String.Join("|",above)+","+String.Join("|",ranks)+","+String.Join("|",visible)+","+focusedElement+","+coverRank);
                if(++count%25==0)output.Flush();
                next+=frequency/200; long left=next-timer.ElapsedTicks;
                if(left>frequency/1000)Thread.Sleep((int)(left*1000/frequency)-1);
                while(timer.ElapsedTicks<next)Thread.SpinWait(40);
                if(timer.ElapsedTicks-next>frequency/20)next=timer.ElapsedTicks;
            }
        } timeEndPeriod(1);
    }
    static Control Add(Control c,Control parent,string name,int x,int y,int w,int h) {c.Name=name;if(!(c is Label))c.AccessibleName=name;c.SetBounds(x,y,w,h);parent.Controls.Add(c);return c;}
    static void CreateFixture() {
        var ready=new ManualResetEvent(false);
        ui=new Thread(()=> {
            cover=new SafeForm{Text="Screenplay test cover",BackColor=Color.FromArgb(36,40,48),StartPosition=FormStartPosition.Manual};
            cover.SetBounds(70,140,560,620); var ch=cover.Handle;
            // Show at HWND_BOTTOM with SWP_NOACTIVATE. No Show(), Activate(), Focus(), or foreground API.
            SetWindowPos(ch,new IntPtr(1),70,140,560,620,0x50); coverHwnd=ch.ToInt64();
            fixture=new SafeForm{Text="Screenplay Native Fixture",StartPosition=FormStartPosition.Manual}; fixture.SetBounds(80,150,520,570);
            var menu=new MainMenu(); var demo=new MenuItem("&Demo"); int menuCount=0;
            var menuState=(Label)Add(new Label{Text="Menu count: 0"},fixture,"MenuState",20,330,450,24);
            demo.MenuItems.Add(new MenuItem("&Increment",(s,e)=>{menuState.Text="Menu count: "+(++menuCount);}));menu.MenuItems.Add(demo);fixture.Menu=menu;
            var text=(TextBox)Add(new TextBox{Text="seed"},fixture,"DemoText",20,20,450,30);
            var count=(Label)Add(new Label{Text="Presses: 0"},fixture,"PressState",230,65,220,25);int presses=0;
            var button=(Button)Add(new Button{Text="Apply"},fixture,"Apply",20,60,180,32);button.Click+=(s,e)=>{count.Text="Presses: "+(++presses);};
            Add(new CheckBox{Text="Enabled preview"},fixture,"Preview",20,105,350,28);
            Add(new RangeTrackBar{Minimum=0,Maximum=100,Value=20,SmallChange=1,LargeChange=10,TickFrequency=10},fixture,"Intensity",20,145,450,45);
            var list=(ListBox)Add(new ListBox{},fixture,"Items",20,195,450,125);for(int i=0;i<100;i++)list.Items.Add("Item "+i);
            var art=(Panel)Add(new ArtPanel{BackColor=Color.White},fixture,"Animation",20,370,450,90);int tick=0;
            art.Paint+=(s,e)=>{e.Graphics.Clear(Color.White);e.Graphics.FillRectangle(Brushes.SteelBlue,(tick*7)%400,20,45,45);};
            var timer=new System.Windows.Forms.Timer{Interval=33};timer.Tick+=(s,e)=>{tick++;art.Invalidate();};timer.Start();
            var fh=fixture.Handle;foreach(Control c in fixture.Controls){var ignored=c.Handle;}
            targets=new[]{fh.ToInt64()};targetPids=new[]{(uint)Process.GetCurrentProcess().Id};SetWindowPos(fh,new IntPtr(1),80,150,520,570,0x50);
            ready.Set();Application.Run();timer.Dispose();fixture.Dispose();cover.Dispose();
        }); ui.SetApartmentState(ApartmentState.STA);ui.IsBackground=true;ui.Start();if(!ready.WaitOne(10000))throw new Exception("Fixture startup timed out");
    }
    static Dictionary<string,object> Data(string line){return json.Deserialize<Dictionary<string,object>>(line);}
    static void Reply(object value){Console.WriteLine(json.Serialize(value));Console.Out.Flush();}
    public static int Main(string[] args) {
        root=args[0];Directory.CreateDirectory(root);SetProcessDpiAwarenessContext(new IntPtr(-4));
        monitor=new Thread(Monitor){IsBackground=true};monitor.Start();Thread.Sleep(100);
        AutomationFocusChangedEventHandler focusHandler=ReadFocused;
        try{ReadFocused(null,null);Automation.AddAutomationFocusChangedEventHandler(focusHandler);}catch{}
        try {
            string line;while((line=Console.ReadLine())!=null) {
                try {var d=Data(line);string op=(string)d["op"];
                    if(op=="fixture") {CreateFixture();Reply(new{pid=Process.GetCurrentProcess().Id,windowId=fixture.Handle.ToInt64().ToString(),cover=coverHwnd});}
                    else if(op=="charmap") Reply(new{error="Measured unsafe launch route disabled; use isolated mode."});
                    else if(op=="quit"){Reply(new{ok=true});break;}
                    else Reply(new{error="Unknown command"});
                }catch(Exception e){Reply(new{error=e.ToString()});}
            }
        } finally {
            try{Automation.RemoveAutomationFocusChangedEventHandler(focusHandler);}catch{}
            if(fixture!=null)fixture.BeginInvoke((Action)(()=>Application.ExitThread()));
            if(ui!=null)ui.Join(3000);Thread.Sleep(100);running=false;monitor.Join(3000);
        } return 0;
    }
}
