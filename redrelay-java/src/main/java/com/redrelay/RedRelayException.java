package com.redrelay;

/**
 * Thrown for hub errors, HTTP errors, and transport failures.
 * status is the HTTP status (0 for network/parse failures before a response),
 * code is the hub error code when provided (otherwise a client-side code).
 */
public class RedRelayException extends RuntimeException {
    private static final long serialVersionUID = 1L;

    private final int status;
    private final String code;

    public RedRelayException(String message) {
        this(message, 0, null, null);
    }

    public RedRelayException(String message, int status, String code) {
        this(message, status, code, null);
    }

    public RedRelayException(String message, int status, String code, Throwable cause) {
        super(message, cause);
        this.status = status;
        this.code = code;
    }

    public int getStatus() { return status; }

    public String getCode() { return code; }

    @Override
    public String toString() {
        return "RedRelayException[status=" + status + ", code=" + code + "]: " + getMessage();
    }
}
