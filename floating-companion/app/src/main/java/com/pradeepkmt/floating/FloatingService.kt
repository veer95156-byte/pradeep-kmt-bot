package com.pradeepkmt.floating

import android.app.*
import android.content.*
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.IBinder
import android.view.*
import android.webkit.*
import android.widget.*
import kotlin.math.max
import kotlin.math.min

class FloatingService : Service() {
    private lateinit var wm: WindowManager
    private var bubble: TextView? = null
    private var panel: LinearLayout? = null
    private var web: WebView? = null
    private var expanded = false
    private var params: WindowManager.LayoutParams? = null
    private val channel="floating_dashboard"

    override fun onCreate() {
        super.onCreate()
        wm=getSystemService(WINDOW_SERVICE) as WindowManager
        if(Build.VERSION.SDK_INT>=26) {
            val ch=NotificationChannel(channel,"Floating Dashboard",NotificationManager.IMPORTANCE_LOW)
            getSystemService(NotificationManager::class.java).createNotificationChannel(ch)
        }
        val notification=if(Build.VERSION.SDK_INT>=26) Notification.Builder(this,channel).setContentTitle("PRADEEP Floating Dashboard").setContentText("Floating dashboard is ready").setSmallIcon(android.R.drawable.ic_menu_view).build()
        else Notification.Builder(this).setContentTitle("PRADEEP Floating Dashboard").setSmallIcon(android.R.drawable.ic_menu_view).build()
        startForeground(42,notification)
        showBubble()
    }
    private fun lp(w:Int,h:Int)=WindowManager.LayoutParams(w,h,if(Build.VERSION.SDK_INT>=26) WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY else WindowManager.LayoutParams.TYPE_PHONE,WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,PixelFormat.TRANSLUCENT)
    private fun bg(color:Int,r:Float)=GradientDrawable().apply{setColor(color);cornerRadius=r}
    private fun showBubble() {
        if(bubble!=null)return
        val b=TextView(this).apply { text="P"; textSize=21f; setTextColor(Color.WHITE); gravity=Gravity.CENTER; background=bg(Color.rgb(19,91,76),100f); elevation=16f }
        val p=lp(58,58).apply{gravity=Gravity.TOP or Gravity.END;x=10;y=220}
        b.setOnTouchListener(object:View.OnTouchListener{
            var sx=0f;var sy=0f;var ox=0;var oy=0;var moved=false
            override fun onTouch(v:View,e:MotionEvent):Boolean {
                when(e.action){
                    MotionEvent.ACTION_DOWN->{sx=e.rawX;sy=e.rawY;ox=p.x;oy=p.y;moved=false;return true}
                    MotionEvent.ACTION_MOVE->{val dx=(e.rawX-sx).toInt();val dy=(e.rawY-sy).toInt();if(kotlin.math.abs(dx)+kotlin.math.abs(dy)>8)moved=true;p.x=max(0,ox-dx);p.y=max(0,oy+dy);wm.updateViewLayout(b,p);return true}
                    MotionEvent.ACTION_UP->{if(!moved)showPanel();return true}
                };return true
            }
        })
        bubble=b;wm.addView(b,p)
    }
    private fun showPanel() {
        if(expanded)return
        bubble?.let{try{wm.removeView(it)}catch(_:Exception){} };bubble=null
        val root=LinearLayout(this).apply{orientation=LinearLayout.VERTICAL;background=bg(Color.rgb(15,22,32),34f);clipToOutline=true;elevation=24f}
        val bar=LinearLayout(this).apply{orientation=LinearLayout.HORIZONTAL;gravity=Gravity.CENTER_VERTICAL;setPadding(12,6,8,6);background=bg(Color.rgb(24,68,62),30f)}
        val label=TextView(this).apply{text="PRADEEP  •  DASHBOARD";setTextColor(Color.WHITE);textSize=12f}
        val mini=TextView(this).apply{text="—";textSize=24f;setTextColor(Color.WHITE);gravity=Gravity.CENTER}
        val grow=TextView(this).apply{text="↗";textSize=20f;setTextColor(Color.WHITE);gravity=Gravity.CENTER}
        val close=TextView(this).apply{text="×";textSize=24f;setTextColor(Color.WHITE);gravity=Gravity.CENTER}
        bar.addView(label,LinearLayout.LayoutParams(0,48,1f));bar.addView(mini,LinearLayout.LayoutParams(42,48));bar.addView(grow,LinearLayout.LayoutParams(42,48));bar.addView(close,LinearLayout.LayoutParams(36,48))
        val browser=WebView(this).apply{
            settings.javaScriptEnabled=true;settings.domStorageEnabled=true;settings.databaseEnabled=true
            settings.setSupportMultipleWindows(false);settings.javaScriptCanOpenWindowsAutomatically=false
            webViewClient=WebViewClient()
            webChromeClient=WebChromeClient()
            val url=getSharedPreferences("floating",MODE_PRIVATE).getString("url","") ?: ""
            loadUrl(url)
        }
        web=browser
        root.addView(bar);root.addView(browser,LinearLayout.LayoutParams(-1,0,1f))
        val w=resources.displayMetrics.widthPixels
        val h=resources.displayMetrics.heightPixels
        val p=lp(min(w-20,(w*0.92).toInt()),min(h-80,(h*0.78).toInt())).apply{gravity=Gravity.CENTER}
        params=p;panel=root;expanded=true;wm.addView(root,p)
        mini.setOnClickListener{minimize()}
        close.setOnClickListener{stopSelf()}
        grow.setOnClickListener{
            val big=resources.displayMetrics.heightPixels-60
            p.width=if(p.width<resources.displayMetrics.widthPixels*0.95) resources.displayMetrics.widthPixels-8 else (resources.displayMetrics.widthPixels*0.78).toInt()
            p.height=if(p.height<big*0.9) big else (big*0.78).toInt()
            wm.updateViewLayout(root,p)
        }
        var downX=0f;var downY=0f;var startX=0;var startY=0
        bar.setOnTouchListener{_,ev->
            when(ev.action){
                MotionEvent.ACTION_DOWN->{downX=ev.rawX;downY=ev.rawY;startX=p.x;startY=p.y;true}
                MotionEvent.ACTION_MOVE->{p.x=startX+(ev.rawX-downX).toInt();p.y=startY+(ev.rawY-downY).toInt();wm.updateViewLayout(root,p);true}
                else->false
            }
        }
    }
    private fun minimize(){
        panel?.let{try{wm.removeView(it)}catch(_:Exception){}}
        panel=null;web=null;expanded=false;showBubble()
    }
    override fun onDestroy(){panel?.let{try{wm.removeView(it)}catch(_:Exception){}};bubble?.let{try{wm.removeView(it)}catch(_:Exception){}};super.onDestroy()}
    override fun onBind(intent:Intent?):IBinder?=null
}
