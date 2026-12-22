package org.chatboxce.lan.sync;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.journeyapps.barcodescanner.ScanOptions;
import java.io.File;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * The phone's side of LAN sync, used through src/renderer/platform/android_lan_sync.ts. Nothing here is logged:
 * no body, token, code or address.
 *
 * Large messages cross the Capacitor bridge in pieces (appendBody, readAnswer), because the bridge copies a
 * whole call into several Java strings at once.
 */
@CapacitorPlugin(name = "LanSync", permissions = { @Permission(alias = "camera", strings = { Manifest.permission.CAMERA }) })
public class LanSyncPlugin extends Plugin {

    /** Answers up to this many bytes are returned at once. */
    private static final int PIECE = 512 * 1024;

    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final Set<Cancel> running = new HashSet<>();
    private CredentialStore store;
    private LanSyncClient client;

    // The request being uploaded and the answer being read. Guarded by this.
    private String uploadId;
    private Body upload;
    private String answerId;
    private Body answer;
    private int answers;

    @Override
    public void load() {
        Context context = getContext().getApplicationContext();
        // Never part of backups or device transfer, and not reachable from the web view.
        store = new CredentialStore(new File(context.getNoBackupFilesDir(), "lan-sync-pairing"), new AndroidKeys());
        client = new LanSyncClient(store, new WifiRoutes(context), new NsdFinder(context), new Timeouts());
    }

    @Override
    protected void handleOnDestroy() {
        // Not on the main thread, which may not touch sockets.
        new Thread(this::cancelAll).start();
        worker.shutdown();
    }

    @PluginMethod
    public void isSupported(PluginCall call) {
        JSObject result = new JSObject();
        result.put("supported", true);
        call.resolve(result);
    }

    /** Answered at once: it must not wait behind a request that takes minutes. */
    @PluginMethod
    public void getState(PluginCall call) {
        call.resolve(state(store.load()));
    }

    @PluginMethod
    public void pair(PluginCall call) {
        String text = call.getString("text");
        String deviceName = call.getString("deviceName");
        run(call, cancel -> call.resolve(state(client.pair(text, deviceName, cancel))));
    }

    @PluginMethod
    public synchronized void appendBody(PluginCall call) {
        String id = call.getString("bodyId");
        String chunk = call.getString("chunk");
        if (id == null || chunk == null) {
            call.reject("Invalid request", LanSyncException.FAILED);
            return;
        }
        if (Boolean.TRUE.equals(call.getBoolean("first", false))) {
            uploadId = id;
            upload = new Body();
        }
        if (!id.equals(uploadId)) {
            call.reject("Cancelled", LanSyncException.FAILED);
            return;
        }
        try {
            // Past the limit nothing more is kept; request() answers "too large".
            if (upload.length() <= HttpExchange.MAX_ANSWER) {
                upload.append(chunk);
            }
            call.resolve();
        } catch (OutOfMemoryError e) {
            uploadId = null;
            upload = null;
            call.reject("Not enough memory", LanSyncException.FAILED);
        }
    }

    @PluginMethod
    public void request(PluginCall call) {
        String text = call.getString("body");
        String bodyId = call.getString("bodyId");
        Body body;
        synchronized (this) {
            body = text != null ? Body.of(text) : bodyId != null && bodyId.equals(uploadId) ? upload : null;
            uploadId = null;
            upload = null;
            answerId = null;
            answer = null;
        }
        // The bridge's copy of the text is not needed again.
        call.getData().remove("body");
        if (body == null) {
            call.reject("No request body", LanSyncException.FAILED);
            return;
        }
        run(call, cancel -> {
            LanSyncClient.Response response = client.sync(body, cancel);
            JSObject result = new JSObject();
            result.put("status", response.status);
            if (response.body.length() <= PIECE) {
                result.put("body", response.body.text());
            } else {
                synchronized (this) {
                    cancel.check();
                    answerId = "answer-" + ++answers;
                    answer = response.body;
                    result.put("answerId", answerId);
                }
            }
            call.resolve(result);
        });
    }

    @PluginMethod
    public synchronized void readAnswer(PluginCall call) {
        String id = call.getString("answerId");
        int offset = call.getInt("offset", -1);
        if (id == null || !id.equals(answerId) || offset < 0 || offset >= answer.length()) {
            call.reject("Cancelled", LanSyncException.FAILED);
            return;
        }
        int next = answer.cut(offset, PIECE);
        JSObject result = new JSObject();
        result.put("chunk", answer.text(offset, next));
        result.put("next", next);
        result.put("done", next == answer.length());
        if (next == answer.length()) {
            answerId = null;
            answer = null;
        }
        call.resolve(result);
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        cancelAll();
        call.resolve();
    }

    @PluginMethod
    public void unpair(PluginCall call) {
        // Cancel first: from then on no running pairing can save itself again.
        cancelAll();
        store.clear();
        call.resolve();
    }

    // Camera

    @PluginMethod
    public void scan(PluginCall call) {
        if (!getContext().getPackageManager().hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)) {
            call.reject("This device has no camera", LanSyncException.FAILED);
        } else if (getPermissionState("camera") != PermissionState.GRANTED) {
            requestPermissionForAlias("camera", call, "onCameraPermission");
        } else {
            openScanner(call);
        }
    }

    @PermissionCallback
    private void onCameraPermission(PluginCall call) {
        if (getPermissionState("camera") == PermissionState.GRANTED) {
            openScanner(call);
        } else {
            call.reject("Camera access was not allowed", "CAMERA_DENIED");
        }
    }

    private void openScanner(PluginCall call) {
        ScanOptions options = new ScanOptions()
            .setDesiredBarcodeFormats(ScanOptions.QR_CODE)
            .setBeepEnabled(false)
            .setOrientationLocked(false)
            .setPrompt("");
        try {
            startActivityForResult(call, options.createScanIntent(getContext()), "onScanned");
        } catch (RuntimeException e) {
            call.reject("The camera could not be opened", LanSyncException.FAILED);
        }
    }

    @ActivityCallback
    private void onScanned(PluginCall call, ActivityResult result) {
        if (call == null) {
            return;
        }
        Intent data = result.getData();
        String text = result.getResultCode() == Activity.RESULT_OK && data != null ? data.getStringExtra("SCAN_RESULT") : null;
        JSObject scanned = new JSObject();
        scanned.put("text", text == null ? JSObject.NULL : text);
        call.resolve(scanned);
    }

    // Work off the bridge thread, one piece at a time

    private interface Work {
        void run(Cancel cancel) throws LanSyncException;
    }

    private void run(PluginCall call, Work work) {
        Cancel cancel = new Cancel();
        synchronized (running) {
            running.add(cancel);
        }
        try {
            worker.execute(() -> {
                try {
                    cancel.check();
                    work.run(cancel);
                } catch (LanSyncException e) {
                    call.reject(e.getMessage(), e.code);
                } catch (RuntimeException | OutOfMemoryError e) {
                    // The cause is not passed on: Capacitor would log it.
                    call.reject("Sync connection failed", LanSyncException.FAILED);
                } finally {
                    synchronized (running) {
                        running.remove(cancel);
                    }
                }
            });
        } catch (RuntimeException e) {
            call.reject("The app is closing", LanSyncException.FAILED);
        }
    }

    private void cancelAll() {
        synchronized (running) {
            for (Cancel cancel : running) {
                cancel.cancel();
            }
        }
        synchronized (this) {
            uploadId = null;
            upload = null;
            answerId = null;
            answer = null;
        }
    }

    private static JSObject state(Pairing pairing) {
        JSObject state = new JSObject();
        state.put("paired", pairing != null);
        if (pairing != null) {
            state.put("hostId", pairing.hostId);
            state.put("hostName", pairing.hostName);
            if (pairing.lastAddress != null) {
                state.put("lastAddress", pairing.lastAddress);
            }
        }
        return state;
    }
}
