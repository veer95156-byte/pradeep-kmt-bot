package com.pradeepkmt.floating

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.Settings
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.webkit.*
import android.widget.*

class MainActivity : Activity() {
    private lateinit var prefs: android.content.SharedPreferences
    private lateinit var web: WebView
    private lateinit var urlInput: EditText
    private fun panelBg(color:Int, radius:Float)=GradientDrawable().apply { setColor(color); cornerRadius=radius }
    private fun pill(text:String): TextView = TextView(this).apply {
        this.text=text; textSize=12f; setTextColor(Color.WHITE); gravity=Gravity.CENTER
        setPadding(18,0,18,0); background=GradientDrawable(
            GradientDrawable.Orientation.LEFT_RIGHT, intArrayOf(Color.rgb(13,139,112),Color.rgb(15,91,105))
        ).apply { cornerRadius=28f; setStroke(1,Color.rgb(116,230,211)) }
        elevation=5f
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor=Color.rgb(7,25,23)
        window.navigationBarColor=Color.rgb(5,18,17)
        window.decorView.systemUiVisibility=0
        CookieManager.getInstance().setAcceptCookie(true)
        prefs=getSharedPreferences("floating",MODE_PRIVATE)
        val saved=prefs.getString("url","") ?: ""
        if(saved.startsWith("https://")) showDashboard(saved) else showSetup()
    }

    private fun applySystemInsets(view: View) {
        view.setOnApplyWindowInsetsListener { v,insets ->
            val top:Int; val bottom:Int
            if(android.os.Build.VERSION.SDK_INT>=30) {
                val bars=insets.getInsets(WindowInsets.Type.statusBars() or WindowInsets.Type.navigationBars())
                top=bars.top; bottom=bars.bottom
            } else {
                @Suppress("DEPRECATION") top=insets.systemWindowInsetTop
                @Suppress("DEPRECATION") bottom=insets.systemWindowInsetBottom
            }
            v.setPadding(v.paddingLeft,top,v.paddingRight,bottom); insets
        }
        view.requestApplyInsets()
    }

    private fun showSetup() {
        val root=LinearLayout(this).apply {
            orientation=LinearLayout.VERTICAL; gravity=Gravity.CENTER
            setPadding(24,28,24,28); setBackgroundColor(Color.rgb(7,20,25))
        }
        val title=TextView(this).apply {
            text="🤖  PRADEEP KMT BOT"; textSize=24f; setTextColor(Color.WHITE)
            gravity=Gravity.CENTER; setPadding(8,8,8,22)
        }
        val info=TextView(this).apply {
            text="अपने Dashboard का HTTPS लिंक डालें। इसके बाद Dashboard सीधे ऐप में खुलेगा।"
            textSize=15f; setTextColor(Color.LTGRAY); gravity=Gravity.CENTER; setPadding(4,8,4,18)
        }
        urlInput=EditText(this).apply {
            hint="https://your-dashboard-link"; setSingleLine(true); setTextColor(Color.WHITE)
            setHintTextColor(Color.GRAY)
            inputType=android.text.InputType.TYPE_CLASS_TEXT or android.text.InputType.TYPE_TEXT_VARIATION_URI
            setPadding(14,14,14,14)
        }
        val open=Button(this).apply { text="OPEN DASHBOARD" }
        root.addView(title); root.addView(info)
        root.addView(urlInput,LinearLayout.LayoutParams(-1,ViewGroup.LayoutParams.WRAP_CONTENT))
        root.addView(open,LinearLayout.LayoutParams(-1,ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin=20 })
        setContentView(root); applySystemInsets(root)
        open.setOnClickListener {
            val value=urlInput.text.toString().trim()
            if(!value.startsWith("https://")) { urlInput.error="HTTPS Dashboard URL डालें"; return@setOnClickListener }
            prefs.edit().putString("url",value).apply(); showDashboard(value)
        }
    }

    private fun showDashboard(url:String) {
        val page=LinearLayout(this).apply { orientation=LinearLayout.VERTICAL; setBackgroundColor(Color.rgb(5,17,18)) }
        val toolbar=LinearLayout(this).apply {
            orientation=LinearLayout.HORIZONTAL; gravity=Gravity.CENTER_VERTICAL
            setPadding(14,8,14,8); background=panelBg(Color.rgb(10,66,57),0f)
            elevation=8f
        }
        val logo=TextView(this).apply {
            text="🤖"; textSize=22f; gravity=Gravity.CENTER
            background=panelBg(Color.rgb(18,104,88),40f)
        }
        val title=LinearLayout(this).apply { orientation=LinearLayout.VERTICAL; gravity=Gravity.CENTER_VERTICAL; setPadding(10,0,4,0) }
        title.addView(TextView(this).apply { text="PRADEEP KMT BOT"; textSize=15f; setTextColor(Color.WHITE); setTypeface(null,1) })
        title.addView(TextView(this).apply { text="BOT CONTROL CENTER"; textSize=9f; setTextColor(Color.rgb(142,231,214)); letterSpacing=0.12f })
        val float=pill("↗  FLOATING MODE")
        toolbar.addView(logo,LinearLayout.LayoutParams(42,42))
        toolbar.addView(title,LinearLayout.LayoutParams(0,48,1f))
        toolbar.addView(float,LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT,42))
        web=WebView(this).apply {
            settings.javaScriptEnabled=true; settings.domStorageEnabled=true; settings.databaseEnabled=true
            settings.javaScriptCanOpenWindowsAutomatically=false; settings.setSupportMultipleWindows(false)
            settings.loadsImagesAutomatically=true; settings.defaultTextEncodingName="UTF-8"
            settings.saveFormData=true
            CookieManager.getInstance().setAcceptCookie(true)
            webViewClient=object:WebViewClient() {
                override fun onPageFinished(view:WebView?,url:String?) { CookieManager.getInstance().flush() }
            }
            webChromeClient=WebChromeClient()
            loadUrl(url)
        }
        page.addView(toolbar)
        page.addView(web,LinearLayout.LayoutParams(-1,0,1f))
        setContentView(page); applySystemInsets(page)
        float.setOnClickListener {
            if(!Settings.canDrawOverlays(this)) {
                startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION,Uri.parse("package:$packageName")))
                Toast.makeText(this,"Display over other apps अनुमति दें, फिर FLOATING MODE दबाएँ",Toast.LENGTH_LONG).show()
            } else {
                CookieManager.getInstance().flush()
                startForegroundService(Intent(this,FloatingService::class.java).setAction("OPEN_PANEL"))
                Toast.makeText(this,"PRADEEP KMT BOT Floating Mode चालू",Toast.LENGTH_SHORT).show()
            }
        }
    }

    override fun onPause() { if(::web.isInitialized) CookieManager.getInstance().flush(); super.onPause() }
    @Deprecated("Deprecated in Android")
    override fun onBackPressed() { if(::web.isInitialized&&web.canGoBack()) web.goBack() else super.onBackPressed() }
    override fun onDestroy() { if(::web.isInitialized) web.destroy(); super.onDestroy() }
}