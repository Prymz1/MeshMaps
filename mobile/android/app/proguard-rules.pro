# MeshMaps Android Release R8 / ProGuard Rules
-keepattributes *Annotation*,Signature,InnerClasses,EnclosingMethod,SourceFile,LineNumberTable

# Keep MeshMaps native Activities, Services, Local Server, and Capacitor Plugins
-keep class com.prymz.meshmaps.** { *; }

# Keep Capacitor core bridge & all registered Capacitor plugins (@CapacitorPlugin / @PluginMethod / @PermissionCallback)
-keep class com.getcapacitor.** { *; }
-keep @com.getcapacitor.annotation.CapacitorPlugin class * { *; }
-keepclassmembers class * extends com.getcapacitor.Plugin {
    @com.getcapacitor.PluginMethod public void *(com.getcapacitor.PluginCall);
    @com.getcapacitor.annotation.PermissionCallback private void *(com.getcapacitor.PluginCall);
    @com.getcapacitor.annotation.ActivityCallback private void *(com.getcapacitor.PluginCall, androidx.activity.result.ActivityResult);
}

# Keep WebView JavaScript interfaces
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
