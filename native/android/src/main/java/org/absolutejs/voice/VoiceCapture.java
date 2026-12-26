package org.absolutejs.voice;

import android.content.Context;
import android.content.pm.PackageManager;
import com.google.android.gms.tasks.Task;
import com.google.android.play.core.integrity.IntegrityManagerFactory;
import com.google.android.play.core.integrity.StandardIntegrityManager;
import java.util.Base64;
import java.security.MessageDigest;
import java.nio.charset.StandardCharsets;

public final class VoiceCapture {
  private VoiceCapture() {}

  public static Task<StandardIntegrityManager.StandardIntegrityTokenProvider> prepare(Context context, long project) {
    return IntegrityManagerFactory.createStandard(context).prepareIntegrityToken(
        StandardIntegrityManager.PrepareIntegrityTokenRequest.builder().setCloudProjectNumber(project).build());
  }

  public static Task<String> prove(Context context, StandardIntegrityManager.StandardIntegrityTokenProvider provider,
      String challenge) throws Exception {
    requirePermission(context);
    String hash = Base64.getUrlEncoder().withoutPadding().encodeToString(
        MessageDigest.getInstance("SHA-256").digest(challenge.getBytes(StandardCharsets.UTF_8)));
    return provider.request(StandardIntegrityManager.StandardIntegrityTokenRequest.builder()
        .setRequestHash(hash).build()).continueWith(task -> {
          requirePermission(context);
          return task.getResult().token();
        });
  }

  private static void requirePermission(Context context) {
    if (context.checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED)
      throw new SecurityException("Microphone permission required");
  }
}
