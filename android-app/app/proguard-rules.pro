# Keep RedRelay data models & core classes for Gson reflection
-keep class com.redrelay.android.core.** { *; }
-keep class com.redrelay.android.telemetry.** { *; }
-keep class com.redrelay.android.network.** { *; }
-keep class com.redrelay.android.redis.** { *; }
-keep class com.redrelay.android.service.** { *; }
-keep class com.redrelay.android.ui.state.** { *; }
-keep class com.redrelay.android.ui.navigation.** { *; }

# Keep @JavascriptInterface methods intact in R8 release builds
-keep class com.redrelay.android.ui.AndroidConsoleJsBridge { *; }
-keepclassmembers class com.redrelay.android.ui.AndroidConsoleJsBridge {
    @android.webkit.JavascriptInterface <methods>;
}

# Gson, TypeToken, Enums & OkHttp rules for R8 full mode
-keepattributes Signature,InnerClasses,EnclosingMethod,JavascriptInterface
-keepattributes *Annotation*
-keep class com.google.gson.reflect.TypeToken { *; }
-keep class * extends com.google.gson.reflect.TypeToken { *; }
-keepclassmembers,allowobfuscation class * {
    @com.google.gson.annotations.SerializedName <fields>;
}
-keepclassmembers enum * {
    public static **[] values();
    public static ** valueOf(java.lang.String);
}

# BouncyCastle SCrypt & Conscrypt/OkHttp optional refs
-keep class org.bouncycastle.crypto.generators.SCrypt { *; }
-dontwarn okhttp3.**
-dontwarn okio.**
-dontwarn javax.annotation.**
-dontwarn org.bouncycastle.**
-dontwarn java.lang.invoke.StringConcatFactory
