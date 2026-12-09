package com.pradeepkmt.floating

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.Settings
import android.graphics.Color
import android.view.Gravity
import android.view.ViewGroup
import android.widget.*

class MainActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val prefs = getSharedPreferences("floating", MODE_PRIVATE)
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(24, 28, 24, 28)
            setBackgroundColor(Color.rgb(12, 20, 30))
        }
        val title = TextView(this).apply { text = "PRADEEP\nFLOATING DASHBOARD"; textSize = 24f; setTextColor(Color.WHITE); gravity = Gravity.CENTER; setPadding(8,8,8,22) }
        val info = TextView(this).apply { text = "अपना मौजूदा Dashboard URL डालें। फिर पूरा Dashboard WhatsApp के ऊपर Floating Window में खुलेगा।"; textSize=15f; setTextColor(Color.LTGRAY); gravity=Gravity.CENTER; setPadding(4,8,4,18) }
        val url = EditText(this).apply {
            hint = "https://your-dashboard-link"
            setSingleLine(true)
            setTextColor(Color.WHITE); setHintTextColor(Color.GRAY)
            setPadding(14,14,14,14)
            setText(prefs.getString("url","") ?: "")
        }
        val start = Button(this).apply { text = "START FLOATING DASHBOARD" }
        val help = TextView(this).apply { text="पहली बार Android की 'Display over other apps' अनुमति देनी होगी।"; setTextColor(Color.LTGRAY); textSize=12f; gravity=Gravity.CENTER; setPadding(8,18,8,8) }
        root.addView(title); root.addView(info)
        root.addView(url, LinearLayout.LayoutParams(-1, ViewGroup.LayoutParams.WRAP_CONTENT))
        root.addView(start, LinearLayout.LayoutParams(-1, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin=20 })
        root.addView(help)
        setContentView(root)
        start.setOnClickListener {
            val value=url.text.toString().trim()
            if (!value.startsWith("https://")) { url.error="https:// वाला Dashboard URL डालें"; return@setOnClickListener }
            prefs.edit().putString("url",value).apply()
            if (!Settings.canDrawOverlays(this)) {
                startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:$packageName")))
                Toast.makeText(this,"Permission देकर ऐप दोबारा खोलें",Toast.LENGTH_LONG).show()
            } else {
                startForegroundService(Intent(this, FloatingService::class.java))
                Toast.makeText(this,"Floating Dashboard शुरू हो गया",Toast.LENGTH_SHORT).show()
                finish()
            }
        }
    }
}
