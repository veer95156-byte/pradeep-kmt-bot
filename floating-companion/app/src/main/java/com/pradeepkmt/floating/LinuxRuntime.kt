package com.pradeepkmt.floating

import android.content.Context
import android.os.StatFs
import java.io.BufferedInputStream
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.Executors
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream
import org.apache.commons.compress.compressors.gzip.GzipCompressorInputStream
import org.apache.commons.compress.compressors.xz.XZCompressorInputStream
import java.nio.file.Files

class LinuxRuntime(private val context: Context) {
    data class Result(val ok: Boolean, val message: String)
    private val worker = Executors.newSingleThreadExecutor()
    val root = File(context.filesDir, "linux/rootfs")
    val home = File(root, "root/pradeep-kmt-bot")
    private val ubuntuArchive = File(context.cacheDir, "ubuntu-base-arm64.tar.gz")
    private val nodeArchive = File(context.cacheDir, "node-arm64.tar.xz")
    private val nodeHome = File(root, "usr/local/node")

    fun isInstalled() = File(root, "usr/bin/bash").exists() && File(root, "etc/os-release").exists()
    fun isNodeInstalled() = File(nodeHome, "bin/node").exists() && File(nodeHome, "bin/npm").exists()

    fun install(onProgress: (String) -> Unit, onComplete: (Result) -> Unit) {
        worker.execute {
            try {
                if (StatFs(context.filesDir.absolutePath).availableBytes < 1_500_000_000L)
                    error("कम से कम 1.5 GB खाली storage चाहिए।")
                if (!isInstalled()) {
                    root.parentFile?.mkdirs()
                    onProgress("Ubuntu ARM64 डाउनलोड हो रहा है…")
                    downloadVerified("https://cdimages.ubuntu.com/ubuntu-base/releases/24.04/release/ubuntu-base-24.04.5-base-arm64.tar.gz", ubuntuArchive,
                        "a91d5a93010193712d346d761372b7c9db6dfcf093893161c64ca107f05914f2", onProgress)
                    onProgress("Ubuntu filesystem extract हो रहा है…")
                    extractTar(ubuntuArchive, root, false, onProgress)
                    ubuntuArchive.delete()
                }
                if (!isNodeInstalled()) {
                    onProgress("Node.js 22 ARM64 डाउनलोड हो रहा है…")
                    downloadVerified("https://nodejs.org/dist/v22.22.2/node-v22.22.2-linux-arm64.tar.xz", nodeArchive,
                        "e9e1930fd321a470e29bb68f30318bf58e3ecb4acb4f1533fb19c58328a091fe", onProgress)
                    onProgress("Node.js और npm install हो रहे हैं…")
                    extractTar(nodeArchive, nodeHome, true, onProgress)
                    nodeArchive.delete()
                }
                installBotAssets(onProgress)
                onComplete(Result(true, "Ubuntu + Node.js + npm तैयार हैं। Bot dependencies और local launch अगला चरण है।"))
            } catch (e: Exception) {
                onComplete(Result(false, e.message ?: "Linux runtime setup failed"))
            }
        }
    }

    private fun downloadVerified(urlText: String, target: File, expected: String, onProgress: (String) -> Unit) {
        val connection = (URL(urlText).openConnection() as HttpURLConnection).apply {
            connectTimeout = 20000; readTimeout = 60000; instanceFollowRedirects = true
            setRequestProperty("User-Agent", "PRADEEP-KMT-BOT-Android")
        }
        try {
            connection.connect()
            if (connection.responseCode !in 200..299) error("Download failed: HTTP ${connection.responseCode}")
            val total = connection.contentLengthLong
            var copied = 0L
            BufferedInputStream(connection.inputStream).use { input ->
                FileOutputStream(target).use { output ->
                    val buffer = ByteArray(65536)
                    while (true) {
                        val count = input.read(buffer); if (count < 0) break
                        output.write(buffer, 0, count); copied += count
                        if (total > 0) onProgress("Download: ${(copied * 100 / total).toInt()}%")
                    }
                }
            }
        } finally { connection.disconnect() }
        val digest = MessageDigest.getInstance("SHA-256")
        target.inputStream().use { input ->
            val buffer = ByteArray(65536)
            while (true) { val n = input.read(buffer); if (n < 0) break; digest.update(buffer, 0, n) }
        }
        val actual = digest.digest().joinToString("") { "%02x".format(it) }
        if (!actual.equals(expected, true)) { target.delete(); error("Downloaded file SHA-256 verification failed") }
    }

    private fun extractTar(archive: File, destination: File, xz: Boolean, onProgress: (String) -> Unit) {
        val staging = File(destination.parentFile, destination.name + "-staging")
        if (staging.exists()) staging.deleteRecursively()
        if (!staging.mkdirs()) error("Cannot create extraction directory")
        val rootPath = staging.toPath().toAbsolutePath().normalize()
        val raw = BufferedInputStream(archive.inputStream())
        val decompressed = if (xz) XZCompressorInputStream(raw) else GzipCompressorInputStream(raw)
        decompressed.use { stream ->
            TarArchiveInputStream(stream).use { tar ->
                var entries = 0
                while (true) {
                    val entry = tar.nextTarEntry ?: break
                    val archiveName = if (xz) entry.name.substringAfter('/', "") else entry.name
                    // Tar archives may prefix paths with "./" or "/". Strip harmless prefixes,
                    // but reject traversal components before resolving inside app-private storage.
                    val parts = archiveName.split('/').filter { it.isNotEmpty() && it != "." }
                    if (parts.isEmpty()) continue
                    if (parts.any { it == ".." }) error("Unsafe path in runtime archive: ${entry.name}")
                    val relative = parts.joinToString("/")
                    // Avoid canonicalFile: it follows existing symlinks during extraction.
                    val outPath = rootPath.resolve(relative).normalize()
                    if (!outPath.startsWith(rootPath)) error("Unsafe path in runtime archive: ${entry.name}")
                    val out = outPath.toFile()
                    when {
                        entry.isDirectory -> out.mkdirs()
                        entry.isSymbolicLink -> {
                            out.parentFile?.mkdirs()
                            // Keep relative Linux links exactly as archived. Absolute links must be
                            // rebased relative to the private rootfs so chroot resolves them internally.
                            Files.deleteIfExists(out.toPath())
                            val rawTarget = java.nio.file.Paths.get(entry.linkName)
                            val linkTarget = if (rawTarget.isAbsolute) {
                                val targetInsideRoot = staging.toPath().resolve(rawTarget.toString().removePrefix("/"))
                                out.parentFile.toPath().relativize(targetInsideRoot)
                            } else {
                                rawTarget
                            }
                            Files.createSymbolicLink(out.toPath(), linkTarget)
                        }
                        entry.isLink -> {
                            out.parentFile?.mkdirs()
                            val targetPath = staging.toPath().resolve(entry.linkName).normalize().toAbsolutePath()
                            if (!targetPath.startsWith(rootPath)) error("Unsafe hard link")
                            Files.deleteIfExists(out.toPath())
                            if (Files.exists(targetPath)) Files.createLink(out.toPath(), targetPath)
                        }
                        entry.isFile -> {
                            out.parentFile?.mkdirs()
                            FileOutputStream(out).use { output -> tar.copyTo(output) }
                            if ((entry.mode and 0b001001001) != 0) out.setExecutable(true, false)
                        }
                    }
                    entries++
                    if (entries % 1200 == 0) onProgress("Runtime files extract हो रही हैं… ($entries)")
                }
            }
        }
        if (xz && !File(staging, "bin/node").exists()) error("Node.js archive incomplete")
        if (!xz && !File(staging, "usr/bin/bash").exists()) error("Ubuntu rootfs archive incomplete")
        if (destination.exists()) destination.deleteRecursively()
        if (!staging.renameTo(destination)) error("Cannot finalize extracted runtime")
    }

    private fun installBotAssets(onProgress: (String) -> Unit) {
        home.mkdirs()
        listOf("index.js", "dashboard.js", "dashboard.html", "package.json", ".env.example").forEach { name ->
            val target = File(home, name)
            if (!target.exists() || name == "dashboard.html") {
                try { context.assets.open("bot/$name").use { input -> target.outputStream().use { input.copyTo(it) } } }
                catch (_: Exception) { if (name != ".env.example") throw IllegalStateException("Bot asset missing: $name") }
            }
        }
        onProgress("Bot source files app-private storage में copy हो गईं।")
    }

    fun close() { worker.shutdown() }
}