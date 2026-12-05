package io.github.iprodev.cfnotifications

import java.security.MessageDigest
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import kotlin.math.abs

/**
 * Checks a request from a json webhook on your server: the raw [body] and the
 * `X-Webhook-Timestamp` and `X-Webhook-Signature` headers. Requests older than
 * [toleranceSeconds] are rejected (0 turns the age check off).
 */
public fun verifyWebhook(
    secret: String,
    body: ByteArray,
    timestamp: String?,
    signature: String?,
    toleranceSeconds: Long = 300,
): Boolean {
    val ts = timestamp?.trim()?.toLongOrNull() ?: return false
    if (secret.isEmpty() || signature == null) return false
    if (toleranceSeconds > 0 && abs(System.currentTimeMillis() / 1000 - ts) > toleranceSeconds) return false
    val mac = Mac.getInstance("HmacSHA256")
    mac.init(SecretKeySpec(secret.toByteArray(Charsets.UTF_8), "HmacSHA256"))
    mac.update("$ts.".toByteArray(Charsets.UTF_8))
    val expected = "v1=" + mac.doFinal(body).joinToString("") { "%02x".format(it) }
    return MessageDigest.isEqual(expected.toByteArray(Charsets.UTF_8), signature.trim().toByteArray(Charsets.UTF_8))
}

/** [verifyWebhook] for a body already read as text (UTF-8). */
public fun verifyWebhook(
    secret: String,
    body: String,
    timestamp: String?,
    signature: String?,
    toleranceSeconds: Long = 300,
): Boolean = verifyWebhook(secret, body.toByteArray(Charsets.UTF_8), timestamp, signature, toleranceSeconds)
