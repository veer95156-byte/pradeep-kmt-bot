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
class FloatingService:Service(){
 private lateinit var wm:WindowManager
 private var bubbleView:TextView?=null;private var panelView:LinearLayout?=null;private var web:WebView?=null;private var expanded=false
 override fun onCreate(){super.onCreate();wm=getSystemService(WINDOW_SERVICE) as WindowManager;if(Build.VERSION.SDK_INT>=26){val c=NotificationChannel("pkm_float","PRADEEP KMT BOT",NotificationManager.IMPORTANCE_LOW);getSystemService(NotificationManager::class.java).createNotificationChannel(c)};val n=if(Build.VERSION.SDK_INT>=26)Notification.Builder(this,"pkm_float").setContentTitle("PRADEEP KMT BOT").setContentText("Floating dashboard active").setSmallIcon(android.R.drawable.ic_menu_view).build()else Notification.Builder(this).setContentTitle("PRADEEP KMT BOT").setSmallIcon(android.R.drawable.ic_menu_view).build();startForeground(42,n)}
 override fun onStartCommand(i:Intent?,f:Int,id:Int):Int{if(i?.action=="OPEN_PANEL")showPanel()else showBubble();return START_STICKY}
 private fun lp(w:Int,h:Int,focus:Boolean)=WindowManager.LayoutParams(w,h,if(Build.VERSION.SDK_INT>=26)WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY else WindowManager.LayoutParams.TYPE_PHONE,WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or(if(focus)WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH else WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE),PixelFormat.TRANSLUCENT).apply{softInputMode=WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE}
 private fun chip(t:String)=TextView(this).apply{text=t;textSize=11f;gravity=Gravity.CENTER;setTextColor(-1);background=GradientDrawable(GradientDrawable.Orientation.LEFT_RIGHT,intArrayOf(Color.rgb(52,140,240),Color.rgb(87,86,223))).apply{cornerRadius=20f;setStroke(1,Color.rgb(169,200,255))}}
 private fun showBubble(){if(bubbleView!=null||expanded)return;val b=chip("PK").apply{textSize=17f;setTypeface(null,1)};val p=lp(60,60,false).apply{gravity=Gravity.TOP or Gravity.END;x=10;y=220};b.setOnTouchListener(object:View.OnTouchListener{var x=0f;var y=0f;var ox=0;var oy=0;var moved=false;override fun onTouch(v:View,e:MotionEvent):Boolean{when(e.action){0->{x=e.rawX;y=e.rawY;ox=p.x;oy=p.y;moved=false};1->{if(!moved)showPanel()};2->{val dx=(e.rawX-x).toInt();val dy=(e.rawY-y).toInt();if(kotlin.math.abs(dx)+kotlin.math.abs(dy)>8)moved=true;p.x=max(0,ox-dx);p.y=max(0,oy+dy);wm.updateViewLayout(b,p)}};return true}});bubbleView=b;wm.addView(b,p)}
 private fun showPanel(){if(expanded)return;bubbleView?.let{try{wm.removeView(it)}catch(_:Exception){}};bubbleView=null
 val root=LinearLayout(this).apply{orientation=1;background=GradientDrawable().apply{setColor(Color.rgb(237,243,255));cornerRadius=26f};clipToOutline=true}
 val bar=LinearLayout(this).apply{gravity=Gravity.CENTER_VERTICAL;setPadding(7,4,7,4);background=GradientDrawable().apply{setColor(Color.rgb(244,247,255));cornerRadius=22f;setStroke(1,Color.WHITE)}}
 val logo=chip("PK");val title=LinearLayout(this).apply{orientation=1;gravity=Gravity.CENTER_VERTICAL};title.addView(TextView(this).apply{text="PRADEEP KMT BOT";textSize=11f;setTextColor(Color.rgb(23,33,59));setTypeface(null,1)});title.addView(TextView(this).apply{text="FLOATING CONTROL";textSize=7f;setTextColor(Color.rgb(89,112,160))})
 val reload=chip("↻");val mini=chip("−");val max=chip("□");val close=chip("×")
 bar.addView(logo,LinearLayout.LayoutParams(32,42));bar.addView(title,LinearLayout.LayoutParams(0,42,1f));for(v in listOf(reload,mini,max,close))bar.addView(v,LinearLayout.LayoutParams(33,36).apply{marginStart=4})
 val browser=WebView(this).apply{settings.javaScriptEnabled=true;settings.domStorageEnabled=true;settings.databaseEnabled=true;settings.saveFormData=true;CookieManager.getInstance().setAcceptCookie(true);webViewClient=WebViewClient();webChromeClient=object:WebChromeClient(){override fun onJsConfirm(view:WebView?,url:String?,message:String?,result:JsResult):Boolean{android.os.Handler(mainLooper).post{android.app.AlertDialog.Builder(this@FloatingService).setTitle("Confirm Action").setMessage(message?: "Are you sure?").setPositiveButton("OK"){_,_->result.confirm()}.setNegativeButton("Cancel"){_,_->result.cancel()}.setOnCancelListener{result.cancel()}.show()};return true};override fun onJsAlert(view:WebView?,url:String?,message:String?,result:JsResult):Boolean{android.os.Handler(mainLooper).post{android.app.AlertDialog.Builder(this@FloatingService).setTitle("PRADEEP KMT BOT").setMessage(message?: "").setPositiveButton("OK"){_,_->result.confirm()}.setOnCancelListener{result.cancel()}.show()};return true}};val u=getSharedPreferences("floating",0).getString("url","")?:"";if(u.startsWith("https://")){val origin=android.net.Uri.parse(u).let{"${it.scheme}://${it.authority}/"};val bundled=assets.open("dashboard.html").bufferedReader().use{it.readText()};loadDataWithBaseURL(origin,bundled,"text/html","UTF-8",null)}}
 web=browser;root.addView(bar);root.addView(browser,LinearLayout.LayoutParams(-1,0,1f));val sw=resources.displayMetrics.widthPixels;val sh=resources.displayMetrics.heightPixels;val p=lp((sw*.95).toInt(),(sh*.80).toInt(),true).apply{gravity=Gravity.CENTER};panelView=root;expanded=true;try{wm.addView(root,p)}catch(e:Exception){expanded=false;panelView=null;showBubble();return}
 reload.setOnClickListener{browser.reload()};mini.setOnClickListener{minimize()};close.setOnClickListener{stopSelf()};max.setOnClickListener{val large=p.width>sw*.9;p.width=if(large)(sw*.82).toInt()else sw-8;p.height=if(large)(sh*.78).toInt()else sh-20;wm.updateViewLayout(root,p)}
 var dx=0f;var dy=0f;var sx=0;var sy=0;bar.setOnTouchListener{_,e->when(e.action){0->{dx=e.rawX;dy=e.rawY;sx=p.x;sy=p.y;true};2->{p.x=sx+(e.rawX-dx).toInt();p.y=sy+(e.rawY-dy).toInt();wm.updateViewLayout(root,p);true};else->false}}
 }
 private fun minimize(){web?.let{CookieManager.getInstance().flush();it.destroy()};panelView?.let{try{wm.removeView(it)}catch(e:Exception){}};web=null;panelView=null;expanded=false;showBubble()}
 override fun onDestroy(){web?.destroy();panelView?.let{try{wm.removeView(it)}catch(e:Exception){}};bubbleView?.let{try{wm.removeView(it)}catch(e:Exception){}};super.onDestroy()}
 override fun onBind(i:Intent?):IBinder?=null
}