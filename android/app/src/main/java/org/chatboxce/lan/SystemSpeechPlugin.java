package org.chatboxce.lan;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import android.speech.ModelDownloadListener;
import android.speech.RecognitionListener;
import android.speech.RecognitionSupport;
import android.speech.RecognitionSupportCallback;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import androidx.annotation.RequiresApi;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

/**
 * Speech recognition that stays on the device. Only createOnDeviceSpeechRecognizer is ever used, and it needs
 * Android 13 (language support and model download). There is no fallback to any other recognizer.
 * All recognizer work and session state live on the main thread.
 */
@CapacitorPlugin(
    name = "SystemSpeech",
    permissions = {
        @Permission(alias = "microphone", strings = { Manifest.permission.RECORD_AUDIO }),
        @Permission(alias = "bluetooth", strings = { Manifest.permission.BLUETOOTH_CONNECT })
    }
)
public class SystemSpeechPlugin extends Plugin {

    private static final long SUPPORT_TIMEOUT_MS = 5000;
    private static final long FINAL_TIMEOUT_MS = 5000;
    private static final long DOWNLOAD_SILENCE_MS = 60000;
    private static final long LEVEL_INTERVAL_MS = 80;

    private final Handler main = new Handler(Looper.getMainLooper());
    /** Recognizers used for language checks and downloads. */
    private final Set<SpeechRecognizer> helpers = new HashSet<>();
    private Session current;

    private boolean isAvailable() {
        return Build.VERSION.SDK_INT >= 33 && SpeechRecognizer.isOnDeviceRecognitionAvailable(getContext());
    }

    private Intent recognizerIntent(String locale) {
        Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        intent.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
        intent.putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true);
        intent.putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, getContext().getPackageName());
        if (locale != null) {
            intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, locale);
        }
        return intent;
    }

    // Permissions

    @PluginMethod
    public void requestAccess(PluginCall call) {
        boolean headset = call.getBoolean("headset", false) && Build.VERSION.SDK_INT >= 31;
        boolean microphone = getPermissionState("microphone") == PermissionState.GRANTED;
        if (microphone && (!headset || getPermissionState("bluetooth") == PermissionState.GRANTED)) {
            resolveAccess(call);
            return;
        }
        String[] aliases = headset ? new String[] { "microphone", "bluetooth" } : new String[] { "microphone" };
        requestPermissionForAliases(aliases, call, "onAccessResult");
    }

    @PermissionCallback
    private void onAccessResult(PluginCall call) {
        if (call != null) {
            resolveAccess(call);
        }
    }

    /** Only the microphone decides; the headset permission is optional. */
    private void resolveAccess(PluginCall call) {
        JSObject result = new JSObject();
        result.put("granted", getPermissionState("microphone") == PermissionState.GRANTED);
        call.resolve(result);
    }

    @PluginMethod
    public void openSettings(PluginCall call) {
        Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
        intent.setData(Uri.fromParts("package", getContext().getPackageName(), null));
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            getContext().startActivity(intent);
            call.resolve();
        } catch (Exception e) {
            call.reject("Could not open settings", "failed", e);
        }
    }

    // Languages

    @PluginMethod
    public void getSupportedLocales(PluginCall call) {
        main.post(() -> {
            if (Build.VERSION.SDK_INT < 33 || !isAvailable()) {
                resolveLocales(call, false, new ArrayList<>(), new ArrayList<>());
                return;
            }
            checkSupport(call);
        });
    }

    @RequiresApi(33)
    private void checkSupport(PluginCall call) {
        SpeechRecognizer recognizer;
        try {
            recognizer = SpeechRecognizer.createOnDeviceSpeechRecognizer(getContext());
        } catch (Exception e) {
            resolveLocales(call, false, new ArrayList<>(), new ArrayList<>());
            return;
        }
        helpers.add(recognizer);
        // A service that cannot report its languages yields empty lists, which the app reads as "unverified".
        Runnable unknown = () -> {
            if (release(recognizer)) {
                resolveLocales(call, true, new ArrayList<>(), new ArrayList<>());
            }
        };
        main.postDelayed(unknown, SUPPORT_TIMEOUT_MS);
        try {
            recognizer.checkRecognitionSupport(
                recognizerIntent(null),
                ContextCompat.getMainExecutor(getContext()),
                new RecognitionSupportCallback() {
                    @Override
                    public void onSupportResult(RecognitionSupport support) {
                        main.removeCallbacks(unknown);
                        if (!release(recognizer)) {
                            return;
                        }
                        // On-device lists only; online languages are deliberately left out.
                        Set<String> all = new LinkedHashSet<>(support.getInstalledOnDeviceLanguages());
                        all.addAll(support.getPendingOnDeviceLanguages());
                        all.addAll(support.getSupportedOnDeviceLanguages());
                        resolveLocales(call, true, new ArrayList<>(all), support.getInstalledOnDeviceLanguages());
                    }

                    @Override
                    public void onError(int error) {
                        main.removeCallbacks(unknown);
                        unknown.run();
                    }
                }
            );
        } catch (Exception e) {
            main.removeCallbacks(unknown);
            unknown.run();
        }
    }

    private void resolveLocales(PluginCall call, boolean available, List<String> locales, List<String> installed) {
        JSObject result = new JSObject();
        result.put("available", available);
        result.put("locales", new JSArray(locales));
        result.put("installedLocales", new JSArray(installed));
        call.resolve(result);
    }

    /** Destroys a helper recognizer once; false if that already happened. */
    private boolean release(SpeechRecognizer recognizer) {
        if (!helpers.remove(recognizer)) {
            return false;
        }
        recognizer.destroy();
        return true;
    }

    // Model download

    @PluginMethod
    public void downloadModel(PluginCall call) {
        String locale = call.getString("locale");
        if (locale == null) {
            call.reject("Missing locale", "failed");
            return;
        }
        main.post(() -> {
            if (Build.VERSION.SDK_INT < 33 || !isAvailable()) {
                call.reject("On-device speech recognition is not available on this device", "unsupported");
                return;
            }
            SpeechRecognizer recognizer = null;
            try {
                recognizer = SpeechRecognizer.createOnDeviceSpeechRecognizer(getContext());
                helpers.add(recognizer);
                if (Build.VERSION.SDK_INT >= 34) {
                    downloadWithProgress(call, recognizer, locale);
                } else {
                    // Android 13 has no listener: the system takes over. Keep the connection briefly so the request arrives.
                    recognizer.triggerModelDownload(recognizerIntent(locale));
                    SpeechRecognizer pending = recognizer;
                    main.postDelayed(() -> release(pending), DOWNLOAD_SILENCE_MS);
                    resolveDownload(call, "opened-dialog");
                }
            } catch (Exception e) {
                if (recognizer != null) {
                    release(recognizer);
                }
                call.reject("Model download failed: " + e.getMessage(), "failed", e);
            }
        });
    }

    @RequiresApi(34)
    private void downloadWithProgress(PluginCall call, SpeechRecognizer recognizer, String locale) {
        // A service that never reports back counts as scheduled.
        Runnable silent = () -> {
            if (release(recognizer)) {
                resolveDownload(call, "scheduled");
            }
        };
        main.postDelayed(silent, DOWNLOAD_SILENCE_MS);
        recognizer.triggerModelDownload(
            recognizerIntent(locale),
            ContextCompat.getMainExecutor(getContext()),
            new ModelDownloadListener() {
                @Override
                public void onProgress(int completedPercent) {
                    if (!helpers.contains(recognizer)) {
                        return;
                    }
                    main.removeCallbacks(silent);
                    main.postDelayed(silent, DOWNLOAD_SILENCE_MS);
                    JSObject event = new JSObject();
                    event.put("progress", Math.max(0, Math.min(100, completedPercent)) / 100.0);
                    notifyListeners("downloadProgress", event);
                }

                @Override
                public void onSuccess() {
                    main.removeCallbacks(silent);
                    if (release(recognizer)) {
                        resolveDownload(call, "installed");
                    }
                }

                @Override
                public void onScheduled() {
                    main.removeCallbacks(silent);
                    silent.run();
                }

                @Override
                public void onError(int error) {
                    main.removeCallbacks(silent);
                    if (release(recognizer)) {
                        call.reject("Model download failed (error " + error + ")", "failed");
                    }
                }
            }
        );
    }

    private void resolveDownload(PluginCall call, String status) {
        JSObject result = new JSObject();
        result.put("status", status);
        call.resolve(result);
    }

    // Live recognition

    @PluginMethod
    public void start(PluginCall call) {
        String id = call.getString("id");
        String locale = call.getString("locale");
        if (id == null || locale == null) {
            call.reject("Missing id or locale", "failed");
            return;
        }
        main.post(() -> {
            if (ContextCompat.checkSelfPermission(getContext(), Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                call.reject("Microphone access is turned off", "permission-denied");
                return;
            }
            if (Build.VERSION.SDK_INT < 33 || !isAvailable()) {
                call.reject("On-device speech recognition is not available on this device", "unsupported");
                return;
            }
            endSession();
            Session session = new Session(id, recognizerIntent(locale));
            try {
                session.recognizer = SpeechRecognizer.createOnDeviceSpeechRecognizer(getContext());
                current = session;
                session.recognizer.setRecognitionListener(session);
                session.listen();
                call.resolve();
            } catch (Exception e) {
                endSession();
                call.reject("Could not start speech recognition: " + e.getMessage(), "failed", e);
            }
        });
    }

    @PluginMethod
    public void stop(PluginCall call) {
        String id = call.getString("id");
        main.post(() -> {
            if (current != null && current.id.equals(id)) {
                current.stop();
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        String id = call.getString("id");
        main.post(() -> {
            if (current != null && current.id.equals(id)) {
                endSession();
            }
            call.resolve();
        });
    }

    /** Drops the running session without emitting anything. */
    private void endSession() {
        Session session = current;
        current = null;
        if (session == null) {
            return;
        }
        main.removeCallbacks(session.restart);
        main.removeCallbacks(session.finalTimeout);
        if (session.recognizer != null) {
            session.recognizer.cancel();
            session.recognizer.destroy();
        }
    }

    @Override
    protected void handleOnDestroy() {
        endSession();
        main.removeCallbacksAndMessages(null);
        for (SpeechRecognizer recognizer : helpers) {
            recognizer.destroy();
        }
        helpers.clear();
    }

    /**
     * One dictation. The recognizer ends each utterance at a pause, so it is restarted and the results joined
     * until the app calls stop or a whole utterance passes in silence.
     */
    private class Session implements RecognitionListener {

        final String id;
        final Intent intent;
        SpeechRecognizer recognizer;
        private String committed = "";
        private String partial = "";
        private boolean stopping;
        private boolean restarting;
        private long lastLevel;

        final Runnable restart = () -> {
            restarting = false;
            listen();
        };
        final Runnable finalTimeout = () -> finish(false);

        Session(String id, Intent intent) {
            this.id = id;
            this.intent = intent;
        }

        void listen() {
            recognizer.startListening(intent);
        }

        void stop() {
            if (stopping) {
                return;
            }
            stopping = true;
            if (restarting) {
                // Between utterances: everything heard is already final.
                finish(true);
                return;
            }
            recognizer.stopListening();
            main.postDelayed(finalTimeout, FINAL_TIMEOUT_MS);
        }

        private String text(String latest) {
            if (latest.isEmpty()) {
                return committed;
            }
            // Chinese and Japanese are written without spaces between utterances.
            String language = intent.getStringExtra(RecognizerIntent.EXTRA_LANGUAGE);
            boolean unspaced = language.startsWith("zh") || language.startsWith("cmn") || language.startsWith("ja");
            return committed.isEmpty() ? latest : committed + (unspaced ? "" : " ") + latest;
        }

        private JSObject event() {
            JSObject data = new JSObject();
            data.put("id", id);
            return data;
        }

        private void finish(boolean isFinal) {
            if (current != this) {
                return;
            }
            JSObject data = event();
            data.put("text", text(partial));
            data.put("isFinal", isFinal);
            endSession();
            notifyListeners("end", data);
        }

        private String firstResult(Bundle results) {
            ArrayList<String> matches = results == null ? null : results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
            return matches == null || matches.isEmpty() || matches.get(0) == null ? "" : matches.get(0).trim();
        }

        @Override
        public void onPartialResults(Bundle results) {
            String latest = firstResult(results);
            if (current != this || latest.isEmpty()) {
                return;
            }
            partial = latest;
            JSObject data = event();
            data.put("text", text(partial));
            notifyListeners("partial", data);
        }

        @Override
        public void onResults(Bundle results) {
            if (current != this) {
                return;
            }
            String latest = firstResult(results);
            if (latest.isEmpty()) {
                latest = partial;
            }
            committed = text(latest);
            partial = "";
            if (stopping || latest.isEmpty()) {
                finish(true);
                return;
            }
            restarting = true;
            main.post(restart);
        }

        @Override
        public void onError(int error) {
            if (current != this) {
                return;
            }
            // Silence, or a stop with nothing more to recognize.
            if (error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT || stopping) {
                finish(true);
                return;
            }
            String code = "failed";
            if (error == SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS) {
                code = "permission-denied";
            } else if (error == 12 || error == 13) {
                // ERROR_LANGUAGE_NOT_SUPPORTED, ERROR_LANGUAGE_UNAVAILABLE
                code = "unsupported";
            }
            JSObject data = event();
            data.put("code", code);
            data.put("message", "Speech recognition failed (error " + error + ")");
            data.put("text", text(partial));
            endSession();
            notifyListeners("error", data);
        }

        @Override
        public void onRmsChanged(float rmsdB) {
            long now = SystemClock.elapsedRealtime();
            if (current != this || now - lastLevel < LEVEL_INTERVAL_MS) {
                return;
            }
            lastLevel = now;
            JSObject data = event();
            // Recognizers report roughly -2 to 10 dB.
            data.put("level", (double) Math.max(0f, Math.min(1f, (rmsdB + 2f) / 12f)));
            notifyListeners("level", data);
        }

        @Override
        public void onReadyForSpeech(Bundle params) {}

        @Override
        public void onBeginningOfSpeech() {}

        @Override
        public void onBufferReceived(byte[] buffer) {}

        @Override
        public void onEndOfSpeech() {}

        @Override
        public void onEvent(int eventType, Bundle params) {}
    }
}
