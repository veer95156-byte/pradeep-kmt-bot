package com.pradeepkmt.floating

import android.content.Context
import java.io.BufferedInputStream
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.Executors
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream
import org.apache.commons.compress.compressors.gzip.GzipCompressorInputStream
import java.nio.file.Files
import java.nio.file.LinkOption

/**
 * Installs the verified ARM64 Ubuntu base rootfs into app-private storage.
 * This is only the rootfs bootstrap layer; it does not claim the bot is ready
 * until Node/npm, project dependencies and the proroot process are smoke-tested.
 */
class LinuxRuntime(private val context: Context) {
    data class Result(val ok: Boolean, val message: String)

    private val worker = Executors.newSingleThreadExecutor()
    private val root = File(context.filesDir, "linux/rootfs")
    private val archive = File(context.cacheDir, "ubuntu-base-arm64.tar.gz")

    fun isInstalled(): Boolean =
        File(root, "usr/bin/bash").exists() && File(root, "etc/os-release").exists()

    fun install(onProgress: (String) -> Unit, onComplete: (Result) -> Unit) {
        worker.execute {
            try {
                if (!isInstalled()) {
                    root.parentFile?.mkdirs()
                    onProgress("Ubuntu ARM64 root filesystem डाउनलोड हो रहा है…")
                    downloadVerified(onProgress)
                    onProgress("Ubuntu filesystem extract हो रहा है…")
                    extractRootfs(archive, root, onProgress)
                    archive.delete()
                }
                onComplete(Result(true, "Ubuntu ARM64 rootfs तैयार है। अगला चरण Node.js और bot setup है।"))
            } catch (e: Exception) {
                onComplete(Result(false, e.message ?: "Linux runtime setup failed"))
            }
        }
    }

    private fun downloadVerified(onProgress: (String) -> Unit) {
        val url = URL("https://cdimage.ubuntu.com/ubuntu-base/releases/24.04/release/ubuntu-base-24.04.5-base-arm64.tar.gz")
        val expected = "a91d5a93010193712d346d761372b7c9db6dfcf093893161c64ca107f05914f2"
        val connection = (url.openConnection() as HttpURLConnection).apply {
            connectTimeout = 20000
            readTimeout = 60000
            instanceFollowRedirects = true
            setRequestProperty("User-Agent", "PRADEEP-KMT-BOT-Android")
        }
        try {
            connection.connect()
            if (connection.responseCode !in 200..299) error("Ubuntu download failed: HTTP ${connection.responseCode}")
            val total = connection.contentLengthLong
            var copied = 0L
            BufferedInputStream(connection.inputStream).use { input ->
                FileOutputStream(archive).use { output ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        val count = input.read(buffer)
                        if (count < 0) break
                        output.write(buffer, 0, count)
                        copied += count
                        if (total > 0) onProgress("Ubuntu download: ${(copied * 100 / total).toInt()}%")
                    }
                }
            }
        } finally {
            connection.disconnect()
        }
        val digest = MessageDigest.getInstance("SHA-256")
        archive.inputStream().use { input ->
            val buffer = ByteArray(64 * 1024)
            while (true) {
                val n = input.read(buffer)
                if (n < 0) break
                digest.update(buffer, 0, n)
            }
        }
        val actual = digest.digest().joinToString("") { "%02x".format(it) }
        if (!actual.equals(expected, ignoreCase = true)) {
            archive.delete()
            error("Ubuntu archive SHA-256 verification failed")
        }
    }

    private fun extractRootfs(tarGz: File, destination: File, onProgress: (String) -> Unit) {
        val staging = File(destination.parentFile, "rootfs-staging")
        if (staging.exists()) staging.deleteRecursively()
        if (!staging.mkdirs()) error("Cannot create Linux runtime directory")
        val canonicalRoot = staging.canonicalFile.toPath()
        GzipCompressorInputStream(BufferedInputStream(tarGz.inputStream())).use { gzip ->
            TarArchiveInputStream(gzip).use { tar ->
                var entries = 0
                while (true) {
                    val entry = tar.nextTarEntry ?: break
                    val out = File(staging, entry.name).canonicalFile
                    if (!out.toPath().startsWith(canonicalRoot)) error("Unsafe path in Ubuntu archive")
                    when {
                        entry.isDirectory -> out.mkdirs()
                        entry.isSymbolicLink -> {
                            out.parentFile?.mkdirs()
                            if (out.exists() || Files.isSymbolicLink(out.toPath())) out.delete()
                            Files.createSymbolicLink(out.toPath(), out.parentFile.toPath().resolve(entry.linkName))
                        }
                        entry.isLink -> {
                            out.parentFile?.mkdirs()
                            val target = File(staging, entry.linkName).canonicalFile
                            if (!target.toPath().startsWith(canonicalRoot)) error("Unsafe hard link in Ubuntu archive")
                            if (target.exists()) Files.createLink(out.toPath(), target.toPath())
                        }
                        entry.isFile -> {
                            out.parentFile?.mkdirs()
                            FileOutputStream(out).use { output -> tar.copyTo(output) }
                            if ((entry.mode and 0b001001001) != 0) out.setExecutable(true, false)
                        }
                    }
                    entries++
                    if (entries % 1500 == 0) onProgress("Ubuntu files extract हो रही हैं… ($entries)")
                }
            }
        }
        if (!File(staging, "usr/bin/bash").exists()) error("Ubuntu rootfs archive incomplete")
        if (destination.exists()) destination.deleteRecursively()
        if (!staging.renameTo(destination)) error("Cannot finalize Ubuntu rootfs")
    }

    fun close() {
        worker.shutdown()
    }
}
