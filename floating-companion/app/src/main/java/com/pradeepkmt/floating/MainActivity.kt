package com.pradeepkmt.floating
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.Settings
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.view.*
import android.webkit.*
import android.widget.*
import androidx.fragment.app.FragmentActivity
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

class MainActivity:FragmentActivity(){
 private lateinit var prefs:android.content.SharedPreferences
 private lateinit var web:WebView
 private lateinit var fingerprint:TextView
 private object Vault{
  private const val alias="pkm_owner_password_key"
  private fun key():SecretKey{
   val ks=KeyStore.getInstance("AndroidKeyStore").apply{load(null)}
   (ks.getKey(alias,null) as? SecretKey)?.let{return it}
   val g=KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES,"AndroidKeyStore")
   g.init(KeyGenParameterSpec.Builder(alias,KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT).setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setRandomizedEncryptionRequired(true).build())
   return g.generateKey()
  }
  fun save(c:MainActivity,p:String){if(p.isBlank())return;val x=Cipher.getInstance("AES/GCM/NoPadding");x.init(Cipher.ENCRYPT_MODE,key());val data=x.doFinal(p.toByteArray());c.getSharedPreferences("secure_login",0).edit().putString("iv",Base64.encodeToString(x.iv,2)).putString("pw",Base64.encodeToString(data,2)).apply()}
  fun read(c:MainActivity):String?=try{val p=c.getSharedPreferences("secure_login",0);val iv=Base64.decode(p.getString("iv",null),2);val data=Base64.decode(p.getString("pw",null),2);val x=Cipher.getInstance("AES/GCM/NoPadding");x.init(Cipher.DECRYPT_MODE,key(),GCMParameterSpec(128,iv));String(x.doFinal(data))}catch(e:Exception){null}
 }
 @JavascriptInterface fun saveOwnerPassword(p:String){Vault.save(this,p)}
 private fun bg(c:Int,r:Float)=GradientDrawable().apply{setColor(c);cornerRadius=r}
 private fun button(t:String)=TextView(this).apply{text=t;textSize=12f;gravity=Gravity.CENTER;setTextColor(Color.WHITE);background=GradientDrawable(GradientDrawable.Orientation.LEFT_RIGHT,intArrayOf(Color.rgb(52,140,240),Color.rgb(87,86,223))).apply{cornerRadius=22f;setStroke(1,Color.rgb(169,200,255))}}
 companion object { var resultHandler: ((String, Int) -> Unit)? = null }
 private lateinit var statusText: TextView
 private lateinit var outputText: TextView
 private lateinit var linuxRuntime: LinuxRuntime
 private fun runTermux(action: String) {
  try {
   val command = Intent().setClassName("com.termux", "com.termux.app.RunCommandService")
    .setAction("com.termux.RUN_COMMAND")
    .putExtra("com.termux.RUN_COMMAND_PATH", "/data/data/com.termux/files/usr/bin/bash")
    .putExtra("com.termux.RUN_COMMAND_ARGUMENTS", arrayOf("-lc", "bash ~/pradeep-kmt-bot/mobile-control.sh $action"))
    .putExtra("com.termux.RUN_COMMAND_WORKDIR", "/data/data/com.termux/files/home")
    .putExtra("com.termux.RUN_COMMAND_BACKGROUND", true)
    .putExtra("com.termux.RUN_COMMAND_LABEL", "PRADEEP KMT BOT: $action")
   val callback = Intent(this, TermuxResultReceiver::class.java).setAction("com.pradeepkmt.floating.TERMUX_RESULT")
   val flags = android.app.PendingIntent.FLAG_ONE_SHOT or if (android.os.Build.VERSION.SDK_INT >= 31) android.app.PendingIntent.FLAG_MUTABLE else 0
   val pending = android.app.PendingIntent.getBroadcast(this, (System.currentTimeMillis() % Int.MAX_VALUE).toInt(), callback, flags)
   command.putExtra("com.termux.RUN_COMMAND_PENDING_INTENT", pending)
   startService(command)
   statusText.text = "Command sent to Termux…"
  } catch (e: Exception) {
   statusText.text = "Termux connection failed: ${e.message ?: "check permissions"}"
  }
 }
 private fun homeButton(label: String, action: () -> Unit): Button = Button(this).apply {
  text = label; isAllCaps = false; textSize = 15f; setOnClickListener { action() }
 }
 private fun showHome() {
  val root = LinearLayout(this).apply { orientation = 1; setPadding(20,24,20,20); setBackgroundColor(Color.rgb(237,243,255)) }
  root.addView(TextView(this).apply { text="PRADEEP KMT BOT"; textSize=24f; setTextColor(Color.rgb(23,33,59)); setTypeface(null,1) })
  root.addView(TextView(this).apply { text="TERMUX CONTROL CENTER"; textSize=11f; setTextColor(Color.rgb(89,112,160)) })
  statusText = TextView(this).apply { text="Termux status not checked"; textSize=15f; setTextColor(Color.rgb(23,33,59)); setPadding(0,24,0,16) }
  root.addView(statusText)
  val grid = LinearLayout(this).apply { orientation=1 }
  grid.addView(homeButton("INSTALL EMBEDDED LINUX") {
   statusText.text = "Linux runtime setup शुरू हो रहा है…"
   linuxRuntime.install({ message -> runOnUiThread { statusText.text = message } }) { result ->
    runOnUiThread {
     statusText.text = if (result.ok) "LINUX ROOTFS READY" else "LINUX SETUP FAILED"
     outputText.text = result.message
    }
   }
  })
  grid.addView(homeButton("↻  CHECK STATUS") { runTermux("status") })
  grid.addView(homeButton("▶  START BOT") { runTermux("start") })
  grid.addView(homeButton("■  STOP BOT") { runTermux("stop") })
  grid.addView(homeButton("⟳  RESTART BOT") { runTermux("restart") })
  grid.addView(homeButton("▤  VIEW LIVE LOGS") { runTermux("logs") })
  grid.addView(homeButton("OPEN OWNER DASHBOARD") { showDashboard("http://127.0.0.1:3000/") })
  grid.addView(homeButton("FLOATING DASHBOARD") {
   if (!Settings.canDrawOverlays(this)) startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:$packageName")))
   else startForegroundService(Intent(this, FloatingService::class.java).setAction("OPEN_PANEL"))
  })
  root.addView(grid)
  outputText = TextView(this).apply { text="Command output will appear here."; textSize=12f; setTextColor(Color.rgb(40,52,76)); setPadding(10,14,10,14); background=bg(Color.WHITE,18f) }
  root.addView(outputText, LinearLayout.LayoutParams(-1,0,1f))
  setContentView(root)
  resultHandler = { message, code -> runOnUiThread { statusText.text = if (code == 0) "Termux connected" else "Termux response (exit $code)"; outputText.text = message } }
  runTermux("status")
 }
 override fun onCreate(b:Bundle?){super.onCreate(b);window.statusBarColor=Color.rgb(237,243,255);window.navigationBarColor=Color.rgb(237,243,255);window.decorView.systemUiVisibility=View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;prefs=getSharedPreferences("floating",0);linuxRuntime=LinuxRuntime(this);CookieManager.getInstance().setAcceptCookie(true);showHome()}
 private fun setup(){val l=LinearLayout(this).apply{orientation=1;gravity=Gravity.CENTER;setPadding(24,28,24,28);setBackgroundColor(Color.rgb(237,243,255))};l.addView(TextView(this).apply{text="PRADEEP KMT BOT";textSize=24f;setTextColor(Color.rgb(23,33,59));gravity=Gravity.CENTER});val input=EditText(this).apply{hint="Paste your HTTPS dashboard link";setSingleLine(true);setTextColor(Color.rgb(23,33,59));setHintTextColor(Color.rgb(113,128,156));background=bg(Color.rgb(244,247,255),24f);setPadding(18,16,18,16)};l.addView(input,LinearLayout.LayoutParams(-1,-2));l.addView(Button(this).apply{text="OPEN DASHBOARD";setOnClickListener{val u=input.text.toString().trim();if(!u.startsWith("https://")){input.error="HTTPS link required"}else{prefs.edit().putString("url",u).apply();showDashboard(u)}}});setContentView(l)}
 private fun injectCapture(v:WebView){val js="""(function(){if(window.__pkmHook)return;window.__pkmHook=1;let p='',f=document.getElementById('form'),i=document.getElementById('pw');if(!f||!i)return;i.addEventListener('input',()=>p=i.value);let old=fetch;window.fetch=async function(){let a=arguments,r=await old.apply(this,a);try{let u=String(a[0]?.url||a[0]||'');if(u.includes('/api/login')&&r.ok&&p&&AndroidVault)AndroidVault.saveOwnerPassword(p)}catch(e){}return r};window.__pkmAuto=function(x){i.value=x;i.dispatchEvent(new Event('input',{bubbles:true}));f.requestSubmit()}})();""";v.evaluateJavascript(js,null)}
 private fun biometricLogin(){val pw=Vault.read(this);if(pw.isNullOrBlank()){Toast.makeText(this,"पहले Dashboard पर पासवर्ड डालकर एक बार Login करें।",Toast.LENGTH_LONG).show();return};if(BiometricManager.from(this).canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG)!=BiometricManager.BIOMETRIC_SUCCESS){Toast.makeText(this,"फोन Settings में Fingerprint सेट करें।",Toast.LENGTH_LONG).show();return};val p=BiometricPrompt(this,ContextCompat.getMainExecutor(this),object:BiometricPrompt.AuthenticationCallback(){override fun onAuthenticationSucceeded(r:BiometricPrompt.AuthenticationResult){web.evaluateJavascript("window.__pkmAuto && window.__pkmAuto("+org.json.JSONObject.quote(pw)+")",null)};override fun onAuthenticationFailed(){Toast.makeText(this@MainActivity,"Fingerprint match नहीं हुआ।",Toast.LENGTH_SHORT).show()}});p.authenticate(BiometricPrompt.PromptInfo.Builder().setTitle("PRADEEP KMT BOT").setSubtitle("Fingerprint से Owner Login").setNegativeButtonText("Cancel").setConfirmationRequired(false).build())}
 private fun showDashboard(u:String){val root=LinearLayout(this).apply{orientation=1;setBackgroundColor(Color.rgb(237,243,255))};val bar=LinearLayout(this).apply{gravity=Gravity.CENTER_VERTICAL;setPadding(9,7,9,7);background=bg(Color.rgb(244,247,255),0f)};val logo=TextView(this).apply{text="PK";textSize=16f;setTypeface(null,1);setTextColor(Color.rgb(69,111,209));gravity=Gravity.CENTER;background=GradientDrawable().apply{colors=intArrayOf(Color.rgb(169,202,255),Color.rgb(117,98,233));cornerRadius=12f;setStroke(1,Color.rgb(255,255,255))}};val title=LinearLayout(this).apply{orientation=1;gravity=Gravity.CENTER_VERTICAL;setPadding(8,0,2,0)};title.addView(TextView(this).apply{text="PRADEEP KMT BOT";textSize=14f;setTextColor(Color.rgb(23,33,59));setTypeface(null,1)});title.addView(TextView(this).apply{text="OWNER CONTROL CENTER";textSize=8f;setTextColor(Color.rgb(89,112,160))});fingerprint=button("☝ LOGIN");val refresh=button("↻");val floating=button("FLOAT");bar.addView(logo,LinearLayout.LayoutParams(40,42));bar.addView(title,LinearLayout.LayoutParams(0,44,1f));bar.addView(fingerprint,LinearLayout.LayoutParams(75,40).apply{marginEnd=5});bar.addView(refresh,LinearLayout.LayoutParams(40,40).apply{marginEnd=5});bar.addView(floating,LinearLayout.LayoutParams(58,40))
 web=WebView(this).apply{settings.javaScriptEnabled=true;settings.domStorageEnabled=true;settings.databaseEnabled=true;settings.saveFormData=true;CookieManager.getInstance().setAcceptCookie(true);addJavascriptInterface(this@MainActivity,"AndroidVault");webViewClient=object:WebViewClient(){override fun onPageFinished(v:WebView?,url:String?){CookieManager.getInstance().flush();injectCapture(this@apply)}};webChromeClient=object:WebChromeClient(){override fun onJsConfirm(view:WebView?,url:String?,message:String?,result:JsResult):Boolean{runOnUiThread{android.app.AlertDialog.Builder(this@MainActivity).setTitle("Confirm Action").setMessage(message?: "Are you sure?").setPositiveButton("OK"){_,_->result.confirm()}.setNegativeButton("Cancel"){_,_->result.cancel()}.setOnCancelListener{result.cancel()}.show()};return true};override fun onJsAlert(view:WebView?,url:String?,message:String?,result:JsResult):Boolean{runOnUiThread{android.app.AlertDialog.Builder(this@MainActivity).setTitle("PRADEEP KMT BOT").setMessage(message?: "").setPositiveButton("OK"){_,_->result.confirm()}.setOnCancelListener{result.cancel()}.show()};return true}};loadUrl(u)}
 root.addView(bar);root.addView(web,LinearLayout.LayoutParams(-1,0,1f));setContentView(root);root.setOnApplyWindowInsetsListener{v,i->val top=i.systemWindowInsetTop;val bottom=i.systemWindowInsetBottom;v.setPadding(0,top,0,bottom);i};fingerprint.setOnClickListener{biometricLogin()};refresh.setOnClickListener{web.reload()};floating.setOnClickListener{if(!Settings.canDrawOverlays(this)){startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION,Uri.parse("package:$packageName")))}else{CookieManager.getInstance().flush();startForegroundService(Intent(this,FloatingService::class.java).setAction("OPEN_PANEL"))}}
 }
 override fun onPause(){if(::web.isInitialized)CookieManager.getInstance().flush();super.onPause()}
 @Deprecated("Deprecated") override fun onBackPressed(){if(::web.isInitialized&&web.canGoBack())web.goBack()else super.onBackPressed()}
 override fun onDestroy(){if(::web.isInitialized)web.destroy();if(::linuxRuntime.isInitialized)linuxRuntime.close();super.onDestroy()}
}