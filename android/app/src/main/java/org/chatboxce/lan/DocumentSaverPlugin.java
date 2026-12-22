package org.chatboxce.lan;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.provider.OpenableColumns;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;

/** Copies an app-private file to a document the user picks. */
@CapacitorPlugin(name = "DocumentSaver")
public class DocumentSaverPlugin extends Plugin {

    @PluginMethod
    public void saveFile(PluginCall call) {
        String suggestedName = call.getString("suggestedName");
        if (suggestedName == null || suggestedName.isEmpty()) {
            call.reject("Save failed: missing suggested name", "INVALID_ARGUMENT");
            return;
        }
        if (resolveSource(call.getString("sourceUri")) == null) {
            call.reject("Save failed: source file is not available", "INVALID_SOURCE");
            return;
        }
        String mimeType = call.getString("mimeType");
        if (mimeType == null || mimeType.isEmpty() || mimeType.equals("*/*")) {
            mimeType = "application/octet-stream";
        }
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType(mimeType);
        intent.putExtra(Intent.EXTRA_TITLE, suggestedName);
        try {
            startActivityForResult(call, intent, "onDocumentCreated");
        } catch (Exception e) {
            call.reject("Save failed: no file picker is available", "PICKER_UNAVAILABLE", e);
        }
    }

    @ActivityCallback
    private void onDocumentCreated(PluginCall call, ActivityResult result) {
        Intent data = result.getData();
        Uri target = result.getResultCode() == Activity.RESULT_OK && data != null ? data.getData() : null;
        if (call == null) {
            // Nobody is waiting (the app was recreated): do not leave an empty document behind.
            if (target != null) {
                deleteEmptyDocument(target);
            }
            return;
        }
        if (result.getResultCode() != Activity.RESULT_OK) {
            call.reject("Save canceled", "SAVE_CANCELED");
            return;
        }
        if (target == null) {
            call.reject("Save failed: missing target uri", "MISSING_TARGET_URI");
            return;
        }
        File source = resolveSource(call.getString("sourceUri"));
        if (source == null) {
            deleteEmptyDocument(target);
            call.reject("Save failed: source file is not available", "INVALID_SOURCE");
            return;
        }
        new Thread(() -> copy(call, source, target)).start();
    }

    private void copy(PluginCall call, File source, Uri target) {
        ContentResolver resolver = getContext().getContentResolver();
        boolean opened = false;
        try {
            // "wt" truncates when the user chose to overwrite an existing document.
            try (InputStream in = new FileInputStream(source); OutputStream out = resolver.openOutputStream(target, "wt")) {
                if (out == null) {
                    throw new IOException("Could not open the target document");
                }
                opened = true;
                byte[] buffer = new byte[64 * 1024];
                int read;
                while ((read = in.read(buffer)) != -1) {
                    out.write(buffer, 0, read);
                }
            }
            JSObject saved = new JSObject();
            saved.put("uri", target.toString());
            call.resolve(saved);
        } catch (Exception e) {
            // Once opened the document is truncated and holds a partial copy; before that it may be the user's own file.
            if (opened) {
                deleteDocument(target);
            } else {
                deleteEmptyDocument(target);
            }
            call.reject("Save failed: " + e.getMessage(), "COPY_FAILED", e);
        }
    }

    /** Removes the placeholder the picker created, but never an existing file the user chose to overwrite. */
    private void deleteEmptyDocument(Uri uri) {
        String[] columns = { OpenableColumns.SIZE };
        try (Cursor cursor = getContext().getContentResolver().query(uri, columns, null, null, null)) {
            if (cursor != null && cursor.moveToFirst() && !cursor.isNull(0) && cursor.getLong(0) == 0) {
                deleteDocument(uri);
            }
        } catch (Exception ignored) {
            // Unknown size: leave the document alone.
        }
    }

    private void deleteDocument(Uri uri) {
        try {
            DocumentsContract.deleteDocument(getContext().getContentResolver(), uri);
        } catch (Exception ignored) {
            // Best effort: not every provider allows deletion.
        }
    }

    /** The source file, only if it really lies inside the app's cache or files directory. */
    private File resolveSource(String sourceUri) {
        if (sourceUri == null) {
            return null;
        }
        String path = sourceUri.startsWith("file:") ? Uri.parse(sourceUri).getPath() : sourceUri;
        if (path == null || !path.startsWith("/")) {
            return null;
        }
        try {
            File file = new File(path).getCanonicalFile();
            for (File root : new File[] { getContext().getCacheDir(), getContext().getFilesDir() }) {
                if (file.getPath().startsWith(root.getCanonicalPath() + File.separator) && file.isFile()) {
                    return file;
                }
            }
        } catch (IOException ignored) {
            // Treated as unavailable.
        }
        return null;
    }
}
