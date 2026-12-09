package com.pradeepkmt.floating

import android.content.Context
import java.io.File
import java.util.concurrent.Executors

class BotRuntime(private val context: Context) {
    @Volatile private var process: Process? = null
    @Volatile private var state = "STOPPED"
    private val io = Executors.newSingleThreadExecutor()
    private val logFile = File(context.filesDir, "bot-runtime.log")

    @Synchronized fun start(onUpdate: (String) -> Unit) {
        if (process?.isAlive == true) { onUpdate("Bot process पहले से चल रहा है।"); return }
        val root = File(context.filesDir, "linux/rootfs")
        val home = File(root, "root/pradeep-kmt-bot")
        val launcher = File(context.applicationInfo.nativeLibraryDir, "libproroot.so")
        if (!File(root, "usr/bin/bash").exists() || !File(root, "usr/local/node/bin/node").exists()) {
            onUpdate("पहले INSTALL EMBEDDED LINUX पूरा करें।"); return
        }
        if (!home.resolve("index.js").exists()) { onUpdate("Bot project files नहीं मिले। Runtime setup दोबारा करें।"); return }
        if (!launcher.exists()) { onUpdate("ARM64 Linux launcher इस build में नहीं मिला।"); return }
        launcher.setExecutable(true, true)
        val command = listOf(
            launcher.absolutePath, "-r", root.absolutePath, "-0", "--link2symlink", "-w", "/root",
            "/bin/bash", "-lc",
            "export PATH=/usr/local/node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin; cd /root/pradeep-kmt-bot && npm install --omit=dev && npm start"
        )
        try {
            val builder = ProcessBuilder(command).redirectErrorStream(true)
            builder.environment()["PROROOT_TMP_DIR"] = context.filesDir.absolutePath
            builder.environment()["HOME"] = "/root"
            builder.directory(context.filesDir)
            process = builder.start()
            state = "RUNNING"
            onUpdate("Bot launcher start हुआ; npm install/start logs नीचे आएँगे।")
            io.execute {
                process?.inputStream?.bufferedReader()?.useLines { lines ->
                    lines.forEach { line ->
                        synchronized(this) {
                            logFile.parentFile?.mkdirs()
                            logFile.appendText(line + "\n")
                        }
                        onUpdate(line)
                    }
                }
                synchronized(this) {
                    state = "STOPPED"
                    process = null
                }
                onUpdate("Bot process बंद हो गया। Logs में आखिरी error देखें।")
            }
        } catch (e: Exception) {
            state = "ERROR"
            onUpdate("Bot start failed: ${e.message}")
        }
    }

    @Synchronized fun stop(onUpdate: (String) -> Unit) {
        val p = process
        if (p == null || !p.isAlive) { state = "STOPPED"; onUpdate("Bot पहले से बंद है।"); return }
        p.destroy()
        io.execute {
            try { if (!p.waitFor(4, java.util.concurrent.TimeUnit.SECONDS)) p.destroyForcibly() } catch (_: Exception) {}
            synchronized(this) { process = null; state = "STOPPED" }
            onUpdate("Bot stop request पूरा हुआ।")
        }
    }

    fun status() = if (process?.isAlive == true) "RUNNING" else state
    fun logs(): String = try { logFile.takeIf { it.exists() }?.readText()?.takeLast(12000) ?: "अभी logs नहीं हैं।" } catch (_: Exception) { "Logs पढ़े नहीं जा सके।" }
}