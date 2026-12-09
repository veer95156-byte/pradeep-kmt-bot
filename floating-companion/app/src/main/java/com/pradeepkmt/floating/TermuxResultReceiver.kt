package com.pradeepkmt.floating

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.widget.Toast

class TermuxResultReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val bundle = intent.getBundleExtra("com.termux.plugin_result_bundle")
        val out = bundle?.getString("com.termux.plugin_result_bundle.stdout").orEmpty()
        val err = bundle?.getString("com.termux.plugin_result_bundle.stderr").orEmpty()
        val code = bundle?.getInt("com.termux.plugin_result_bundle.exit_code", -1) ?: -1
        val message = (out.ifBlank { err }).trim().take(1800)
            .ifBlank { "Termux command finished (exit $code)." }
        MainActivity.resultHandler?.invoke(message, code)
        Toast.makeText(context, message.take(180), Toast.LENGTH_LONG).show()
    }
}
