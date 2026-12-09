package com.pradeepkmt.floating

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.os.Build
import android.os.IBinder

class BotRuntimeService : Service() {
    companion object {
        const val ACTION_START = "com.pradeepkmt.floating.START_BOT"
        const val ACTION_STOP = "com.pradeepkmt.floating.STOP_BOT"
        const val ACTION_STATUS = "com.pradeepkmt.floating.STATUS_BOT"
        @Volatile var runtime: BotRuntime? = null
        @Volatile var listener: ((String) -> Unit)? = null
    }

    override fun onCreate() {
        super.onCreate()
        val manager = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= 26) {
            manager.createNotificationChannel(NotificationChannel("pkm_bot_runtime", "Bot runtime", NotificationManager.IMPORTANCE_LOW))
        }
        runtime = BotRuntime(this)
        startForeground(4107, notification("Bot runtime तैयार है"))
    }

    private fun notification(text: String): Notification {
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or if (Build.VERSION.SDK_INT >= 23) PendingIntent.FLAG_IMMUTABLE else 0)
        val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, "pkm_bot_runtime") else Notification.Builder(this)
        return builder.setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle("PRADEEP KMT BOT").setContentText(text)
            .setContentIntent(open).setOngoing(true).build()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START -> runtime?.start { message -> listener?.invoke(message) }
            ACTION_STOP -> runtime?.stop { message -> listener?.invoke(message) }
            ACTION_STATUS -> listener?.invoke("Bot status: ${runtime?.status() ?: "UNKNOWN"}")
        }
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null
    override fun onDestroy() {
        runtime?.stop { }
        runtime = null
        super.onDestroy()
    }
}