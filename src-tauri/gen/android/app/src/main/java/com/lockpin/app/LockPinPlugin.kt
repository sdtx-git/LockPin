package com.lockpin.app

import android.app.Activity
import android.content.Intent
import android.os.Build
import android.provider.Settings
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.activity.result.ActivityResult
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricManager.Authenticators.BIOMETRIC_STRONG
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

@InvokeArg
class SaveFileArgs {
  lateinit var filename: String
  lateinit var mimeType: String
  lateinit var data: String
}

@InvokeArg
class SecretArgs {
  lateinit var secret: String
}

@InvokeArg
class BlobArgs {
  lateinit var blob: String
}

@TauriPlugin
class LockPinPlugin(private val activity: Activity) : Plugin(activity) {
  private val keyAlias = "lockpin_biometric"
  private val ivSize = 12
  private var pendingSave: ByteArray? = null

  @Command
  fun saveFile(invoke: Invoke) {
    val args = invoke.parseArgs(SaveFileArgs::class.java)
    pendingSave?.fill(0)
    pendingSave = Base64.decode(args.data, Base64.NO_WRAP)
    val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
      addCategory(Intent.CATEGORY_OPENABLE)
      type = args.mimeType
      putExtra(Intent.EXTRA_TITLE, args.filename)
    }
    startActivityForResult(invoke, intent, "onSaveResult")
  }

  @ActivityCallback
  private fun onSaveResult(invoke: Invoke, result: ActivityResult) {
    val data = pendingSave
    pendingSave = null
    val uri = result.data?.data
    if (result.resultCode != Activity.RESULT_OK || uri == null || data == null) {
      data?.fill(0)
      invoke.resolve(JSObject().apply { put("saved", false) })
      return
    }
    try {
      val stream = activity.contentResolver.openOutputStream(uri, "wt")
        ?: throw IllegalStateException("destino indisponível")
      stream.use { it.write(data) }
      invoke.resolve(JSObject().apply { put("saved", true) })
    } catch (e: Exception) {
      invoke.reject("Não foi possível gravar o arquivo: ${e.message}")
    } finally {
      data.fill(0)
    }
  }

  @Command
  fun deviceName(invoke: Invoke) {
    val resolver = activity.contentResolver
    val userName = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N_MR1) Settings.Global.getString(resolver, Settings.Global.DEVICE_NAME) else null
    val samsungName = try {
      Settings.System.getString(resolver, "device_name")
    } catch (e: SecurityException) {
      null
    }
    val model = if (Build.MODEL.startsWith(Build.MANUFACTURER, ignoreCase = true)) Build.MODEL else "${Build.MANUFACTURER.replaceFirstChar { it.uppercase() }} ${Build.MODEL}"
    val name = listOf(userName, samsungName).firstOrNull { !it.isNullOrBlank() } ?: model
    invoke.resolve(JSObject().apply { put("name", name.trim()) })
  }

  @Command
  fun biometricStatus(invoke: Invoke) {
    val available = BiometricManager.from(activity).canAuthenticate(BIOMETRIC_STRONG) == BiometricManager.BIOMETRIC_SUCCESS
    invoke.resolve(JSObject().apply { put("available", available) })
  }

  @Command
  fun biometricProtect(invoke: Invoke) {
    val secret = invoke.parseArgs(SecretArgs::class.java).secret.toByteArray(Charsets.UTF_8)
    val cipher = try {
      Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key()) }
    } catch (e: KeyPermanentlyInvalidatedException) {
      deleteKey()
      Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key()) }
    }
    authenticate(invoke, "Ativar desbloqueio por biometria", cipher) { unlocked ->
      try {
        val ciphertext = unlocked.doFinal(secret)
        val blob = unlocked.iv + ciphertext
        invoke.resolve(JSObject().apply { put("blob", Base64.encodeToString(blob, Base64.NO_WRAP)) })
      } finally {
        secret.fill(0)
      }
    }
  }

  @Command
  fun biometricUnprotect(invoke: Invoke) {
    val blob = Base64.decode(invoke.parseArgs(BlobArgs::class.java).blob, Base64.NO_WRAP)
    if (blob.size <= ivSize) {
      invoke.reject("Dados da biometria inválidos.")
      return
    }
    val cipher = try {
      Cipher.getInstance("AES/GCM/NoPadding").apply {
        init(Cipher.DECRYPT_MODE, existingKey() ?: throw KeyPermanentlyInvalidatedException(), GCMParameterSpec(128, blob, 0, ivSize))
      }
    } catch (e: KeyPermanentlyInvalidatedException) {
      deleteKey()
      invoke.reject("A biometria do aparelho mudou. Entre com a senha mestra.")
      return
    }
    authenticate(invoke, "Desbloquear LockPin", cipher) { unlocked ->
      val plain = unlocked.doFinal(blob, ivSize, blob.size - ivSize)
      try {
        invoke.resolve(JSObject().apply { put("secret", String(plain, Charsets.UTF_8)) })
      } finally {
        plain.fill(0)
      }
    }
  }

  private fun authenticate(invoke: Invoke, title: String, cipher: Cipher, onSuccess: (Cipher) -> Unit) {
    activity.runOnUiThread {
      val callback = object : BiometricPrompt.AuthenticationCallback() {
        override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
          val unlocked = result.cryptoObject?.cipher
          if (unlocked == null) {
            invoke.reject("Biometria sem chave criptográfica.")
            return
          }
          try {
            onSuccess(unlocked)
          } catch (e: Exception) {
            invoke.reject("Falha na biometria: ${e.message}")
          }
        }

        override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
          invoke.reject(errString.toString())
        }
      }
      val prompt = BiometricPrompt(activity as FragmentActivity, ContextCompat.getMainExecutor(activity), callback)
      val info = BiometricPrompt.PromptInfo.Builder()
        .setTitle(title)
        .setNegativeButtonText("Usar senha mestra")
        .setAllowedAuthenticators(BIOMETRIC_STRONG)
        .build()
      prompt.authenticate(info, BiometricPrompt.CryptoObject(cipher))
    }
  }

  private fun keyStore(): KeyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

  private fun existingKey(): SecretKey? = keyStore().getKey(keyAlias, null) as? SecretKey

  private fun deleteKey() {
    keyStore().deleteEntry(keyAlias)
  }

  private fun key(): SecretKey {
    existingKey()?.let { return it }
    val spec = KeyGenParameterSpec.Builder(keyAlias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
      .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
      .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
      .setKeySize(256)
      .setUserAuthenticationRequired(true)
      .setInvalidatedByBiometricEnrollment(true)
      .apply {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
          setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG)
        } else {
          @Suppress("DEPRECATION")
          setUserAuthenticationValidityDurationSeconds(-1)
        }
      }
      .build()
    return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
      init(spec)
      generateKey()
    }
  }
}
