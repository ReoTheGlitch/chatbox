package org.chatboxce.lan;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;
import org.chatboxce.lan.sync.LanSyncPlugin;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Plugins must be registered before the bridge is created.
        registerPlugin(DocumentSaverPlugin.class);
        registerPlugin(SystemSpeechPlugin.class);
        registerPlugin(LanSyncPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
