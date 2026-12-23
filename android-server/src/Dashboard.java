package dev.aicc.server;

import android.Manifest;
import android.app.*;
import android.content.*;
import android.content.pm.PackageManager;
import android.graphics.*;
import android.graphics.drawable.*;
import android.net.Uri;
import android.os.*;
import android.provider.Settings;
import android.text.InputType;
import android.view.*;
import android.widget.*;
import java.util.Locale;
import org.json.JSONObject;

public final class Dashboard extends Activity {
    private static final int INK=0xff0b1219, CARD=0xff15212c, LINE=0xff263745,
        WHITE=0xfff1f7fb, MUTED=0xffa3b6c6, MINT=0xff72edd5, AMBER=0xffffcc85;
    private final Handler main = new Handler(Looper.getMainLooper());
    private LinearLayout page;
    private TextView status, details, endpoint, time, memory, load, power, lock, network;
    private Button toggle, restart, open, copy, password, pair, local, transfer;
    private String address;
    private boolean paired;
    private final Runnable refresh = new Runnable() {
        @Override public void run() { render(); main.postDelayed(this,2000); }
    };

    private int dp(int value) { return Math.round(value*getResources().getDisplayMetrics().density); }
    private GradientDrawable box(int bg, int radius, int border) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(bg);
        d.setCornerRadius(dp(radius));
        if (border != 0) d.setStroke(dp(1),border);
        return d;
    }
    private void put(LinearLayout parent, View view, int top, boolean fill) {
        boolean horizontal = parent.getOrientation()==LinearLayout.HORIZONTAL;
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(horizontal ? (fill ? 0 : -2) : -1,-2,
            horizontal && fill ? 1 : 0);
        p.topMargin=dp(top);
        if (horizontal && parent.getChildCount()>0) p.leftMargin=dp(9);
        parent.addView(view,p);
    }
    private LinearLayout row(LinearLayout parent,int top) {
        LinearLayout line = new LinearLayout(this);
        line.setGravity(Gravity.CENTER_VERTICAL);
        put(parent,line,top,true);
        return line;
    }
    private LinearLayout panel() {
        LinearLayout section = new LinearLayout(this);
        section.setOrientation(LinearLayout.VERTICAL);
        section.setBackground(box(CARD,20,LINE));
        section.setPadding(dp(17),dp(16),dp(17),dp(16));
        put(page,section,14,true);
        return section;
    }
    private TextView text(LinearLayout parent,String label,int size,int color,boolean bold,int top) {
        TextView t = new TextView(this);
        t.setText(label); t.setTextSize(size); t.setTextColor(color);
        t.setTypeface(Typeface.create(bold?"sans-serif-medium":"sans-serif",Typeface.NORMAL));
        t.setLineSpacing(0,1.08f);
        put(parent,t,top,true);
        return t;
    }
    private Button button(LinearLayout parent, String label, View.OnClickListener action) {
        Button b = new Button(this);
        b.setTransformationMethod(null); b.setText(label); b.setTextSize(14);
        b.setPadding(dp(8),dp(9),dp(8),dp(9)); b.setMinHeight(dp(48));
        b.setMinWidth(0); b.setTextColor(WHITE);
        b.setBackground(new RippleDrawable(android.content.res.ColorStateList.valueOf(0x4072edd5),
            box(0xff213340,13,0), null));
        b.setOnClickListener(action); put(parent,b,0,true);
        return b;
    }
    private TextView stat(LinearLayout line,String name) {
        LinearLayout group = new LinearLayout(this);
        group.setOrientation(LinearLayout.VERTICAL);
        put(line,group,0,true);
        text(group,name,12,MUTED,false,0);
        return text(group,"—",17,WHITE,true,4);
    }

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(INK);
        scroll.setOnApplyWindowInsetsListener((view,insets) -> {
            if (Build.VERSION.SDK_INT>=35) {
                Insets bars=insets.getInsets(WindowInsets.Type.systemBars()|WindowInsets.Type.displayCutout());
                view.setPadding(bars.left,bars.top,bars.right,bars.bottom);
            }
            return insets;
        });
        FrameLayout center = new FrameLayout(this);
        page = new LinearLayout(this);
        page.setOrientation(LinearLayout.VERTICAL);
        page.setPadding(dp(18),dp(20),dp(18),dp(30));
        center.addView(page,new FrameLayout.LayoutParams(
            getResources().getConfiguration().screenWidthDp>600?dp(600):-1,-2,Gravity.CENTER_HORIZONTAL));
        scroll.addView(center);
        setContentView(scroll);
        LinearLayout header = row(page,0);
        ImageView mark = new ImageView(this);
        mark.setImageResource(R.drawable.mark);
        header.addView(mark,dp(42),dp(42));
        LinearLayout brand = new LinearLayout(this);
        brand.setOrientation(LinearLayout.VERTICAL);
        put(header,brand,0,true);
        text(brand,"AI Code Chat",20,WHITE,true,0);
        String version;
        try { version = getPackageManager().getPackageInfo(getPackageName(),0).versionName; }
        catch (PackageManager.NameNotFoundException ignored) { version=""; }
        text(brand,"SERVER   /   "+version,11,MINT,true,0).setLetterSpacing(0.12f);
        TextView mode = new TextView(this);
        mode.setText(getPackageName().endsWith(".preview")?"TEST":"ANDROID");
        mode.setTextSize(11); mode.setTextColor(MUTED);
        mode.setPadding(dp(10),dp(6),dp(10),dp(6));
        mode.setBackground(box(CARD,10,LINE));
        put(header,mode,0,false);

        LinearLayout host = panel();
        host.setBackground(new GradientDrawable(GradientDrawable.Orientation.TL_BR,
            new int[]{0xff163335,0xff13242e,0xff14202c}));
        ((GradientDrawable)host.getBackground()).setCornerRadius(dp(20));
        status = text(host,"",23,WHITE,true,0);
        details = text(host,"",14,MUTED,false,5);
        LinearLayout controls = row(host,16);
        toggle = button(controls,"เริ่มเซิร์ฟเวอร์",v -> command(Server.running?Server.STOP:"start"));
        restart = button(controls,"เริ่มใหม่",v -> command(Server.RESTART));
        LinearLayout metrics = row(host,18);
        time = stat(metrics,"เวลาออนไลน์");
        memory = stat(metrics,"RAM · Node");
        load = stat(metrics,"CPU · Node");

        LinearLayout web = panel();
        text(web,"ที่อยู่เซิร์ฟเวอร์",16,WHITE,true,0);
        endpoint = text(web,"",14,MINT,false,6);
        endpoint.setTextIsSelectable(true);
        LinearLayout actions = row(web,13);
        open = button(actions,"เปิดเว็บ",v -> launch(new Intent(Intent.ACTION_VIEW,Uri.parse(address+"/admin"))));
        copy = button(actions,"คัดลอก",v -> copyText(address,false));
        password = button(actions,"รหัสแอดมิน",v -> showPassword());
        network = text(web,"",13,MUTED,false,12);
        pair = button(row(web,11),"เชื่อมกับเว็บเดิม",v -> askPair());
        transfer = button(row(web,8),"ย้ายข้อมูลจาก Termux",v -> askTransfer());
        local = button(row(web,8),"ใช้เฉพาะในเครื่อง",v -> new AlertDialog.Builder(this)
            .setTitle("ยกเลิกการเชื่อม Cloudflare บนเครื่องนี้")
            .setMessage("ระบบจะลบ Tunnel Token และเก็บข้อมูลเว็บบนเครื่องไว้")
            .setPositiveButton("ใช้ในเครื่อง",(d,i)->command("local")).setNegativeButton("ยกเลิก",null).show());

        LinearLayout background = panel();
        text(background,"การทำงานเมื่อปิดจอ",16,WHITE,true,0);
        lock = text(background,"",14,MUTED,false,7);
        power = text(background,"",13,MUTED,false,5);
        Switch boot = new Switch(this);
        boot.setMinHeight(dp(52)); boot.setText("เริ่มต่อหลังเปิดเครื่อง"); boot.setTextSize(15);
        boot.setTextColor(WHITE); boot.setChecked(Server.prefs(this).getBoolean("boot",false));
        boot.setOnCheckedChangeListener((v,value)->Server.prefs(this).edit().putBoolean("boot",value).apply());
        put(background,boot,3,true);
        button(row(background,2),"ตั้งค่าแบตเตอรี่ของแอป",v ->
            launch(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,Uri.parse("package:"+getPackageName()))));
        text(background,"เลือกแบตเตอรี่ → ไม่จำกัด เพื่อช่วยให้เครื่องรับงานได้ต่อเนื่อง แม้ปิดหน้าจอ อาจใช้พลังงานเพิ่มขึ้น",13,MUTED,false,11);
        text(page,"ข้อมูลเก็บไว้ในโทรศัพท์เครื่องนี้ การถอนการติดตั้งจะลบข้อมูลและรหัสของเซิร์ฟเวอร์",12,MUTED,false,16);
    }

    private void enable(Button b, boolean enabled) {
        b.setEnabled(enabled);
        b.setAlpha(enabled?1f:0.42f);
    }

    private void render() {
        boolean active = Server.running, busy = Server.stopping;
        JSONObject s = Server.stats;
        boolean ready = s != null && !busy;
        String tunnel = ready?s.optString("tunnel"):"";
        boolean available = ready && ("online".equals(tunnel)||"local".equals(tunnel))
            && ("online".equals(s.optString("status"))||"idle".equals(s.optString("status")));
        status.setText("●  "+Server.phase);
        status.setTextColor(available?MINT:active||!"หยุดอยู่".equals(Server.phase)?AMBER:WHITE);
        details.setText(ready? "เว็บ "+s.optString("version")+"   ·   ทำงาน "+s.optInt("active")+"   ·   รอคิว "+s.optInt("queued")
            : active?"กำลังตรวจเว็บและฐานข้อมูล…":"เริ่มใช้งานได้ทันทีในเครื่อง หรือลิงก์กับ Cloudflare");
        toggle.setText(active?"หยุดเซิร์ฟเวอร์":"เริ่มเซิร์ฟเวอร์");
        toggle.setTextColor(active?0xffffb9ad:INK);
        toggle.setBackground(new RippleDrawable(android.content.res.ColorStateList.valueOf(0x5049908a),
            box(active?0xff452d32:MINT,13,0),null));
        enable(toggle,!busy); enable(restart,ready);
        long sec = ready?s.optLong("uptime"):0;
        time.setText(ready?String.format(Locale.US,"%02d:%02d:%02d",sec/3600,sec/60%60,sec%60):"—");
        memory.setText(ready?(s.optLong("rss")/1048576)+" MB":"—");
        load.setText(ready?s.optInt("cpu")+"%":"—");
        address = ready?s.optString("url"):"";
        endpoint.setText(ready?address:"เริ่มเซิร์ฟเวอร์เพื่อดู URL");
        enable(open,available); enable(copy,ready); enable(password,RuntimeFiles.home(this).isDirectory());
        if (ready) paired = !"local".equals(tunnel);
        network.setText(active ? ("local".equals(tunnel)?"ปิด Cloudflare · เข้าได้เฉพาะเครื่องนี้":
            (ready?"Cloudflare · "+tunnel:"กำลังตรวจการเชื่อมต่อ"))+"\nหยุดเซิร์ฟเวอร์ก่อนเปลี่ยนการเชื่อมต่อ"
            : paired?"ใช้ URL เดิมของ Cloudflare เมื่อเริ่มเซิร์ฟเวอร์":"ใช้ URL เดิมผ่าน Cloudflare ได้หลังจับคู่ครั้งเดียว");
        ((View)transfer.getParent()).setVisibility(active || RuntimeFiles.home(this).exists()?View.GONE:View.VISIBLE);
        ((View)pair.getParent()).setVisibility(active?View.GONE:View.VISIBLE);
        pair.setText(paired?"จับคู่ Cloudflare ใหม่":"เชื่อมกับเว็บเดิมผ่าน Cloudflare");
        ((View)local.getParent()).setVisibility(!active&&paired?View.VISIBLE:View.GONE);
        boolean exempt = getSystemService(PowerManager.class).isIgnoringBatteryOptimizations(getPackageName());
        lock.setText((Server.awake?"ถือ Wake Lock แล้ว":"ไม่ได้ถือ Wake Lock")+"   ·   "+(exempt?"ไม่จำกัดแบตเตอรี่":"ตรวจข้อจำกัดแบตเตอรี่"));
        Intent bat = registerReceiver(null,new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
        if (bat != null) power.setText(String.format(Locale.US,"แบตเตอรี่  %d%%     อุณหภูมิแบตเตอรี่  %.1f °C",
            bat.getIntExtra(BatteryManager.EXTRA_LEVEL,0)*100/Math.max(1,bat.getIntExtra(BatteryManager.EXTRA_SCALE,100)),
            bat.getIntExtra(BatteryManager.EXTRA_TEMPERATURE,0)/10.0));
    }

    private void launch(Intent intent) {
        try { startActivity(intent); } catch (ActivityNotFoundException e) { toast("ไม่มีแอปสำหรับเปิดหน้านี้"); }
    }
    private void toast(String msg) { Toast.makeText(this,msg,Toast.LENGTH_SHORT).show(); }
    private void command(String action) {
        try {
            Intent intent = new Intent(this,Server.class).setAction(action);
            if (Server.running) startService(intent);
            else {
                startForegroundService(intent);
                if (Build.VERSION.SDK_INT>=33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                        != PackageManager.PERMISSION_GRANTED && !Server.prefs(this).getBoolean("asked",false)) {
                    Server.prefs(this).edit().putBoolean("asked",true).apply();
                    requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS},7);
                }
            }
            main.postDelayed(this::render,250);
        } catch (IllegalStateException | SecurityException e) {
            Server.pairing = null;
            toast("Android ไม่อนุญาตให้เริ่มบริการ ตรวจการตั้งค่าแอป");
        }
    }
    private void copyText(String value, boolean secret) {
        ClipData clip = ClipData.newPlainText("AI Code Chat",value);
        if (secret) {
            PersistableBundle bundle = new PersistableBundle();
            bundle.putBoolean("android.content.extra.IS_SENSITIVE",true);
            clip.getDescription().setExtras(bundle);
        }
        getSystemService(ClipboardManager.class).setPrimaryClip(clip);
        toast("คัดลอกแล้ว");
    }
    private void secure(AlertDialog dialog) {
        dialog.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        dialog.show();
    }
    private void showPassword() {
        try {
            String secret=RuntimeFiles.read(this,"credentials.json").getString("ADMIN_PASSWORD");
            secure(new AlertDialog.Builder(this).setTitle("รหัสแอดมินของโทรศัพท์")
                .setMessage("ใช้รหัสนี้เข้าสู่ระบบหน้า /admin เท่านั้น เก็บเป็นความลับ\n\n"+secret)
                .setPositiveButton("คัดลอกรหัส",(d,i)->copyText(secret,true)).setNegativeButton("ปิด",null).create());
        } catch (Exception e) { toast("เริ่มเซิร์ฟเวอร์เพื่อสร้างรหัสก่อน"); }
    }
    private void askTransfer() {
        EditText input = new EditText(this);
        input.setHint("วางรหัสย้ายข้อมูล");
        input.setSingleLine(true); input.setSaveEnabled(false);
        input.setInputType(InputType.TYPE_CLASS_TEXT|InputType.TYPE_TEXT_VARIATION_PASSWORD);
        input.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        AlertDialog dialog = new AlertDialog.Builder(this).setTitle("ย้ายจาก Termux ก่อนเริ่มครั้งแรก")
            .setMessage("1. คัดลอกคำสั่งไปวางใน Termux เพื่อหยุด aicc ชั่วคราว\n2. วางรหัสที่ได้กลับมาที่นี่ภายใน 5 นาที\n3. เมื่อย้ายแล้วให้ปิดการเริ่ม aicc ของ Termux ตอนบูต\n\nใช้ได้กับโหมดในเครื่องหรือ URL มือถือเดิม ข้อมูลต้นฉบับจะยังอยู่")
            .setView(input).setNeutralButton("คัดลอกคำสั่ง",null)
            .setPositiveButton("ย้ายและเริ่ม",(d,i)->{
                if (input.length()==0) return;
                Server.pairing = input.getText().toString().trim();
                input.getText().clear();
                command("transfer");
            }).setNegativeButton("ยกเลิก",null).create();
        secure(dialog);
        dialog.getButton(AlertDialog.BUTTON_NEUTRAL).setOnClickListener(v->{
            try (java.io.BufferedReader reader = new java.io.BufferedReader(
                    new java.io.InputStreamReader(getAssets().open("migrate.txt"),"UTF-8"))) {
                copyText(reader.readLine(),false);
            } catch (java.io.IOException e) { toast("อ่านคำสั่งไม่ได้"); }
        });
    }
    private void askPair() {
        EditText input = new EditText(this);
        input.setHint("รหัสแอดมินเว็บเดิม");
        input.setSingleLine(true); input.setSaveEnabled(false);
        input.setInputType(InputType.TYPE_CLASS_TEXT|InputType.TYPE_TEXT_VARIATION_PASSWORD);
        input.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        secure(new AlertDialog.Builder(this).setTitle("เชื่อมต่อ Cloudflare")
            .setMessage("หยุด aicc ใน Termux ก่อน ระบบใช้รหัสแอดมินที่ ai-code-chat.tanawutmalirum29.workers.dev เพื่อจับคู่ครั้งเดียว เก็บเฉพาะ Token สำหรับเชื่อมต่อ\n\nข้อมูลใน Termux แยกจากแอปนี้")
            .setView(input).setPositiveButton("จับคู่และเริ่ม",(d,i)->{
                if (input.length()==0) { toast("ต้องใช้รหัสแอดมินเว็บเดิม"); return; }
                Server.pairing=input.getText().toString();
                input.getText().clear();
                command("pair");
            }).setNegativeButton("ยกเลิก",null).create());
    }
    @Override protected void onResume() {
        super.onResume();
        try { paired = "named".equals(RuntimeFiles.read(this,"config.json").optString("tunnel")); }
        catch (Exception ignored) { paired=false; }
        refresh.run();
    }
    @Override protected void onPause() { main.removeCallbacks(refresh); super.onPause(); }
}
