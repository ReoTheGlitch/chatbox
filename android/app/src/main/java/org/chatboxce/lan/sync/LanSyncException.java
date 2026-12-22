package org.chatboxce.lan.sync;

/** A failure with one of the reject codes of the plugin. Messages never hold addresses, tokens or content. */
public final class LanSyncException extends Exception {

    public static final String BAD_TEXT = "BAD_TEXT";
    public static final String BAD_CODE = "BAD_CODE";
    public static final String EXPIRED = "EXPIRED";
    public static final String UNREACHABLE = "UNREACHABLE";
    public static final String WRONG_CERTIFICATE = "WRONG_CERTIFICATE";
    public static final String TIMEOUT = "TIMEOUT";
    public static final String NOT_PAIRED = "NOT_PAIRED";
    public static final String FAILED = "FAILED";

    public final String code;

    public LanSyncException(String code, String message) {
        super(message);
        this.code = code;
    }
}
