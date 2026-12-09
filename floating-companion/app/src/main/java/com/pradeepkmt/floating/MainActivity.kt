package com.pradeepkmt.floating

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.Settings
import android.graphics.Color
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.*
import android.widget.*

class MainActivity : Activity() {
    private lateinit var prefs: android.content.SharedPreferences
    private lateinit var root: LinearLayout
    private lateinit var web: WebView
    private lateinit var urlInput: EditText

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = getSharedPreferences("floating", MODE_PRIVATE)
        val saved = prefs.getString("url", "") ?: ""
        if (saved.startsWith("https://")) showDashboard(saved) else showSetup()
    }

    private fun showSetup() {
        root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(24, 28, 24, 28)
            setBackgroundColor(Color.rgb(10, 22, 30))
        }
        val title = TextView(this).apply {
            text = "PRADEEP\nDASHBOARD APP"; textSize = 25f; setTextColor(Color.WHITE)
            gravity = Gravity.CENTER; setPadding(8, 8, 8, 22)
        }
        val info = TextView(this).apply {
            text = "अपने Dashboard का HTTPS लिंक डालें। इसके बाद Dashboard सीधे ऐप में खुलेगा।"
            textSize = 15f; setTextColor(Color.LTGRAY); gravity = Gravity.CENTER; setPadding(4, 8, 4, 18)
        }
        urlInput = EditText(this).apply {
            hint = "https://your-dashboard-link"; setSingleLine(true)
            setTextColor(Color.WHITE); setHintTextColor(Color.GRAY)
            inputType = android.text.InputType.TYPE_CLASS_TEXT or android.text.InputType.TYPE_TEXT_VARIATION_URI
            setPadding(14, 14, 14, 14)
        }
        val open = Button(this).apply { text = "OPEN DASHBOARD" }
        root.addView(title); root.addView(info)
        root.addView(urlInput, LinearLayout.LayoutParams(-1, ViewGroup.LayoutParams.WRAP_CONTENT))
        root.addView(open, LinearLayout.LayoutParams(-1, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = 20 })
        setContentView(root)
        open.setOnClickListener {
            val value = urlInput.text.toString().trim()
            if (!value.startsWith("https://")) { urlInput.error = "HTTPS Dashboard URL डालें"; return@setOnClickListener }
            prefs.edit().putString("url", value).apply()
            showDashboard(value)
        }
    }

    private fun showDashboard(url: String) {
        val page = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setBackgroundColor(Color.rgb(10, 16, 28)) }
        val toolbar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
            setPadding(12, 4, 12, 4); setBackgroundColor(Color.rgb(17, 75, 65))
        }
        val title = TextView(this).apply { text = "PRADEEP  •  DASHBOARD"; textSize = 15f; setTextColor(Color.WHITE) }
        val float = Button(this).apply { text = "FLOAT"; isAllCaps = false }
        toolbar.addView(title, LinearLayout.LayoutParams(0, 52, 1f))
        toolbar.addView(float, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, 46))
        web = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            settings.javaScriptCanOpenWindowsAutomatically = false
            settings.setSupportMultipleWindows(false)
            settings.loadsImagesAutomatically = true
            settings.defaultTextEncodingName = "UTF-8"
            webViewClient = WebViewClient()
            webChromeClient = WebChromeClient()
            loadUrl(url)
        }
        page.addView(toolbar)
        page.addView(web, LinearLayout.LayoutParams(-1, 0, 1f))
        setContentView(page)
        float.setOnClickListener {
            if (!Settings.canDrawOverlays(this)) {
                startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:$packageName")))
                Toast.makeText(this, "Display over other apps अनुमति दें, फिर FLOAT दबाएँ", Toast.LENGTH_LONG).show()
            } else {
                startForegroundService(Intent(this, FloatingService::class.java).setAction("OPEN_PANEL"))
                Toast.makeText(this, "Floating Dashboard चालू हो गया", Toast.LENGTH_SHORT).show()
            }
        }
    }

    @Deprecated("Deprecated in Android")
    override fun onBackPressed() {
        if (::web.isInitialized && web.canGoBack()) web.goBack() else super.onBackPressed()
    }

    override fun onDestroy() {
        if (::web.isInitialized) web.destroy()
        super.onDestroy()
    }
}