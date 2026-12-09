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

class FloatingService : Service() {
    private lateinit var wm:WindowManager
    private var bubble:TextView?=null
    private var panel:LinearLayout?=null
    private var web:WebView?=null
    private var expanded=false
    private val channel="floating_dashboard"
    override fun onCreate() {
        super.onCreate(); wm=getSystemService(WINDOW_SERVICE) as WindowManager
        CookieManager.getInstance().setAcceptCookie(true)
        if(Build.VERSION.SDK_INT>=26) {
            val ch=NotificationChannel(channel,"PRADEEP KMT BOT",NotificationManager.IMPORTANCE_LOW)
            getSystemService(NotificationManager::class.java).createNotificationChannel(ch)
        }
        val n=if(Build.VERSION.SDK_INT>=26) Notification.Builder(this,channel)
            .setContentTitle("PRADEEP KMT BOT").setContentText("Floating Dashboard ready")
            .setSmallIcon(android.R.drawable.ic_menu_view).build()
        else Notification.Builder(this).setContentTitle("PRADEEP KMT BOT")
            .setSmallIcon(android.R.drawable.ic_menu_view).build()
        startForeground(42,n)
    }
    override fun onStartCommand(intent:Intent?,flags:Int,startId:Int):Int {
        if(intent?.action=="OPEN_PANEL") showPanel() else showBubble()
        return START_STICKY
    }
    private fun lp(w:Int,h:Int,focusable:Boolean):WindowManager.LayoutParams {
        val flags=WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
            (if(focusable) WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH else WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE)
        return WindowManager.LayoutParams(w,h,
            if(Build.VERSION.SDK_INT>=26) WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY else WindowManager.LayoutParams.TYPE_PHONE,
            flags,PixelFormat.TRANSLUCENT).apply { softInputMode=WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE }
    }
    private fun bg(color:Int,radius:Float)=GradientDrawable().apply { setColor(color); cornerRadius=radius }
    private fun chip(text:String):TextView=TextView(this).apply {
        this.text=text; textSize=11f; setTextColor(Color.WHITE); gravity=Gravity.CENTER
        background=GradientDrawable(GradientDrawable.Orientation.LEFT_RIGHT,
            intArrayOf(Color.rgb(15,137,111),Color.rgb(16,83,103))).apply {
            cornerRadius=24f; setStroke(1,Color.rgb(115,225,207))
        }
    }
    private fun showBubble() {
        if(bubble!=null||expanded)return
        val b=TextView(this).apply {
            text="🤖"; textSize=25f; setTextColor(Color.WHITE); gravity=Gravity.CENTER
            background=bg(Color.rgb(19,91,76),100f); elevation=16f
        }
        val p=lp(62,62,false).apply { gravity=Gravity.TOP or Gravity.END; x=10; y=220 }
        b.setOnTouchListener(object:View.OnTouchListener {
            var sx=0f; var sy=0f; var ox=0; var oy=0; var moved=false
            override fun onTouch(v:View,e:MotionEvent):Boolean {
                when(e.action) {
                    MotionEvent.ACTION_DOWN->{sx=e.rawX;sy=e.rawY;ox=p.x;oy=p.y;moved=false;return true}
                    MotionEvent.ACTION_MOVE->{val dx=(e.rawX-sx).toInt();val dy=(e.rawY-sy).toInt()
                        if(kotlin.math.abs(dx)+kotlin.math.abs(dy)>8)moved=true
                        p.x=max(0,ox-dx);p.y=max(0,oy+dy);wm.updateViewLayout(b,p);return true}
                    MotionEvent.ACTION_UP->{if(!moved)showPanel();return true}
                };return true
            }
        })
        bubble=b; try{wm.addView(b,p)}catch(_:Exception){bubble=null}
    }
    private fun showPanel() {
        if(expanded)return
        bubble?.let{try{wm.removeView(it)}catch(_:Exception){}};bubble=null
        val root=LinearLayout(this).apply {
            orientation=LinearLayout.VERTICAL;background=bg(Color.rgb(8,22,25),28f)
            clipToOutline=true;elevation=24f
        }
        val bar=LinearLayout(this).apply {
            orientation=LinearLayout.HORIZONTAL;gravity=Gravity.CENTER_VERTICAL
            setPadding(10,5,8,5);background=bg(Color.rgb(10,66,57),28f)
        }
        val logo=TextView(this).apply{text="🤖";textSize=18f;gravity=Gravity.CENTER}
        val label=LinearLayout(this).apply{orientation=LinearLayout.VERTICAL;gravity=Gravity.CENTER_VERTICAL}
        label.addView(TextView(this).apply{text="PRADEEP KMT BOT";setTextColor(Color.WHITE);textSize=12f;setTypeface(null,1)})
        label.addView(TextView(this).apply{text="FLOATING DASHBOARD";setTextColor(Color.rgb(142,231,214));textSize=8f;letterSpacing=.1f})
        val mini=chip("—");val grow=chip("□");val close=chip("×")
        bar.addView(logo,LinearLayout.LayoutParams(32,46))
        bar.addView(label,LinearLayout.LayoutParams(0,46,1f))
        bar.addView(mini,LinearLayout.LayoutParams(38,38).apply{marginEnd=5})
        bar.addView(grow,LinearLayout.LayoutParams(38,38).apply{marginEnd=5})
        bar.addView(close,LinearLayout.LayoutParams(38,38))
        val browser=WebView(this).apply {
            settings.javaScriptEnabled=true;settings.domStorageEnabled=true;settings.databaseEnabled=true
            settings.setSupportMultipleWindows(false);settings.javaScriptCanOpenWindowsAutomatically=false
            settings.loadsImagesAutomatically=true;settings.saveFormData=true
            CookieManager.getInstance().setAcceptCookie(true)
            webViewClient=object:WebViewClient(){
                override fun onPageFinished(view:WebView?,url:String?){CookieManager.getInstance().flush()}
            }
            webChromeClient=WebChromeClient()
            val url=getSharedPreferences("floating",MODE_PRIVATE).getString("url","")?:""
            if(url.startsWith("https://"))loadUrl(url)
        }
        web=browser;root.addView(bar);root.addView(browser,LinearLayout.LayoutParams(-1,0,1f))
        val sw=resources.displayMetrics.widthPixels;val sh=resources.displayMetrics.heightPixels
        val p=lp((sw*.94).toInt(),(sh*.80).toInt(),true).apply{gravity=Gravity.CENTER}
        panel=root;expanded=true
        try{wm.addView(root,p)}catch(_:Exception){expanded=false;panel=null;showBubble();return}
        mini.setOnClickListener{minimize()}
        close.setOnClickListener{stopSelf()}
        grow.setOnClickListener{
            val fullH=resources.displayMetrics.heightPixels-48;val isLarge=p.width>sw*.90
            p.width=if(isLarge)(sw*.78).toInt() else sw-8
            p.height=if(isLarge)(fullH*.78).toInt() else fullH
            wm.updateViewLayout(root,p)
        }
        var dx=0f;var dy=0f;var sx=0;var sy=0
        bar.setOnTouchListener{_,ev->when(ev.action){
            MotionEvent.ACTION_DOWN->{dx=ev.rawX;dy=ev.rawY;sx=p.x;sy=p.y;true}
            MotionEvent.ACTION_MOVE->{p.x=sx+(ev.rawX-dx).toInt();p.y=sy+(ev.rawY-dy).toInt();wm.updateViewLayout(root,p);true}
            else->false
        }}
        browser.requestFocus()
    }
    private fun minimize(){
        web?.let{CookieManager.getInstance().flush();try{it.stopLoading();it.destroy()}catch(_:Exception){}}
        panel?.let{try{wm.removeView(it)}catch(_:Exception){}}
        web=null;panel=null;expanded=false;showBubble()
    }
    override fun onDestroy(){
        web?.let{CookieManager.getInstance().flush();it.destroy()}
        panel?.let{try{wm.removeView(it)}catch(_:Exception){}}
        bubble?.let{try{wm.removeView(it)}catch(_:Exception){}}
        super.onDestroy()
    }
    override fun onBind(intent:Intent?):IBinder?=null
}