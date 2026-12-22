package org.chatboxce.lan.sync;

import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import java.io.IOException;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;

/** An AES key that never leaves the Android Keystore. */
final class AndroidKeys implements CredentialStore.Keys {

    private static final String STORE = "AndroidKeyStore";
    private static final String ALIAS = "lan-sync-pairing";

    private static KeyStore keyStore() throws GeneralSecurityException, IOException {
        KeyStore store = KeyStore.getInstance(STORE);
        store.load(null);
        return store;
    }

    @Override
    public SecretKey existing() throws GeneralSecurityException, IOException {
        return (SecretKey) keyStore().getKey(ALIAS, null);
    }

    @Override
    public SecretKey create() throws GeneralSecurityException {
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, STORE);
        generator.init(
            new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
        );
        return generator.generateKey();
    }

    @Override
    public void delete() throws GeneralSecurityException, IOException {
        keyStore().deleteEntry(ALIAS);
    }
}
