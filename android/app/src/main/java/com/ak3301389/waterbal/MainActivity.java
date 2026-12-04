package com.ak3301389.waterbal;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.util.Log;
import android.webkit.JavascriptInterface;
import android.webkit.WebSettings;
import android.webkit.WebView;

import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.BridgeActivity;

import java.io.BufferedInputStream;
import java.io.Closeable;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Locale;

/**
 * Основная Activity приложения «Водный баланс».
 *
 * Дополнительно к Capacitor:
 *  - звук напоминаний играет без пользовательского жеста (WebView);
 *  - белые иконки в статус-баре;
 *  - запрос POST_NOTIFICATIONS на Android 13+;
 *  - нативный апдейтер AndroidUpdater: качает .apk в кеш и открывает
 *    системный установщик через FileProvider (см. index.html).
 */
public class MainActivity extends BridgeActivity {

    private static final String TAG = "WaterBalance";
    private static final int REQUEST_POST_NOTIFICATIONS = 4242;
    private static final int REQUEST_INSTALL_PACKAGES = 4243;
    private static final String UPDATE_APK_NAME = "VodniyBalans-update.apk";
    private static final int MAX_REDIRECTS = 5;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private File pendingApk;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setupStatusBar();
        setupWebView();
        requestNotificationPermission();
    }

    // ===== Статус-бар: белые иконки на тёмной шапке =====
    private void setupStatusBar() {
        WindowInsetsControllerCompat controller =
                WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        if (controller != null) {
            controller.setAppearanceLightStatusBars(false);
            controller.setAppearanceLightNavigationBars(false);
        }
    }

    // ===== WebView: звук без жеста + мост AndroidUpdater =====
    private void setupWebView() {
        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView == null) {
            Log.w(TAG, "WebView недоступен — настройки пропущены");
            return;
        }

        WebSettings settings = webView.getSettings();
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setDomStorageEnabled(true);

        webView.addJavascriptInterface(new AndroidUpdaterBridge(), "AndroidUpdater");
    }

    // ===== POST_NOTIFICATIONS (Android 13+) =====
    private void requestNotificationPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return;
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                == PackageManager.PERMISSION_GRANTED) {
            return;
        }
        ActivityCompat.requestPermissions(
                this,
                new String[]{Manifest.permission.POST_NOTIFICATIONS},
                REQUEST_POST_NOTIFICATIONS);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQUEST_POST_NOTIFICATIONS) {
            boolean granted = grantResults.length > 0
                    && grantResults[0] == PackageManager.PERMISSION_GRANTED;
            Log.i(TAG, "POST_NOTIFICATIONS granted=" + granted);
        }
    }

    // ===== Вызов JS из нативного кода (всегда в UI-потоке) =====
    void evaluateJs(final String script) {
        mainHandler.post(() -> {
            try {
                WebView webView = getBridge() != null ? getBridge().getWebView() : null;
                if (webView != null) webView.evaluateJavascript(script, null);
            } catch (Exception e) {
                Log.w(TAG, "evaluateJavascript: " + e.getMessage());
            }
        });
    }

    void emitProgress(final int percent) {
        evaluateJs("window.onAndroidUpdateProgress && window.onAndroidUpdateProgress(" + percent + ");");
    }

    void emitError(final String message) {
        evaluateJs("window.onAndroidUpdateError && window.onAndroidUpdateError(\""
                + escapeJs(message) + "\");");
    }

    private static String escapeJs(String value) {
        if (value == null) return "";
        return value.replace("\\", "\\\\")
                .replace("\"", "\\\"")
                .replace("\r", " ")
                .replace("\n", " ");
    }

    // ===== Установка скачанного APK =====
    private boolean canInstallPackages() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            return getPackageManager().canRequestPackageInstalls();
        }
        return true;
    }

    private void openInstallPermissionSettings() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        try {
            Intent intent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + getPackageName()));
            startActivityForResult(intent, REQUEST_INSTALL_PACKAGES);
        } catch (Exception e) {
            Log.w(TAG, "Не удалось открыть настройки установки: " + e.getMessage());
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQUEST_INSTALL_PACKAGES) return;

        File apkFile = pendingApk;
        if (apkFile == null || !apkFile.exists()) {
            emitError("Файл обновления не найден");
            return;
        }
        if (canInstallPackages()) {
            installApkFile(apkFile);
        } else {
            emitError("Установка из неизвестных источников запрещена");
        }
    }

    void installApkFile(File apkFile) {
        try {
            Uri apkUri = FileProvider.getUriForFile(
                    this, getPackageName() + ".fileprovider", apkFile);
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(apkUri, "application/vnd.android.package-archive");
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(intent);
            emitProgress(100);
        } catch (Exception e) {
            Log.e(TAG, "Не удалось открыть установщик", e);
            emitError("Не удалось открыть установщик: " + e.getMessage());
        }
    }

    private void onApkReady(File apkFile) {
        pendingApk = apkFile;
        if (canInstallPackages()) {
            installApkFile(apkFile);
        } else {
            emitError("Разрешите установку из неизвестных источников");
            openInstallPermissionSettings();
        }
    }

    private void openInBrowser(String url) {
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(intent);
        } catch (Exception e) {
            emitError("Не удалось открыть ссылку: " + e.getMessage());
        }
    }

    // ===== JS-плагин window.AndroidUpdater =====
    public class AndroidUpdaterBridge {

        private volatile boolean downloading = false;

        @JavascriptInterface
        public void downloadAndInstall(String apkUrl) {
            handle(apkUrl);
        }

        @JavascriptInterface
        public void openUpdate(String apkUrl) {
            handle(apkUrl);
        }

        @JavascriptInterface
        public void installApk(String apkUrl) {
            handle(apkUrl);
        }

        @JavascriptInterface
        public boolean isDownloading() {
            return downloading;
        }

        private void handle(final String apkUrl) {
            String url = apkUrl == null ? "" : apkUrl.trim();

            if (url.isEmpty()) {
                emitError("Пустой адрес обновления");
                return;
            }

            String lower = url.toLowerCase(Locale.ROOT);
            if (!lower.startsWith("http") || !lower.contains(".apk")) {
                // Это не файл .apk (например, страница релизов) — открываем браузер
                openInBrowser(url);
                return;
            }

            if (downloading) {
                Log.i(TAG, "Загрузка обновления уже выполняется");
                return;
            }

            downloading = true;
            Thread thread = new Thread(() -> downloadApk(url), "android-updater");
            thread.setDaemon(true);
            thread.start();
        }

        // Скачивание APK в getCacheDir() в фоновом потоке
        private void downloadApk(String apkUrl) {
            HttpURLConnection connection = null;
            InputStream input = null;
            OutputStream output = null;
            File apkFile = new File(getCacheDir(), UPDATE_APK_NAME);

            try {
                URL url = new URL(apkUrl);
                int redirects = 0;

                while (true) {
                    connection = (HttpURLConnection) url.openConnection();
                    connection.setInstanceFollowRedirects(false);
                    connection.setConnectTimeout(20000);
                    connection.setReadTimeout(30000);
                    connection.setRequestProperty("User-Agent", "WaterBalance-Android");
                    connection.setRequestProperty(
                            "Accept",
                            "application/vnd.android.package-archive,application/octet-stream,*/*");
                    connection.connect();

                    int status = connection.getResponseCode();
                    boolean isRedirect = status == HttpURLConnection.HTTP_MOVED_PERM
                            || status == HttpURLConnection.HTTP_MOVED_TEMP
                            || status == HttpURLConnection.HTTP_SEE_OTHER
                            || status == 307
                            || status == 308;

                    if (isRedirect) {
                        String location = connection.getHeaderField("Location");
                        connection.disconnect();
                        connection = null;
                        redirects++;
                        if (location == null || redirects > MAX_REDIRECTS) {
                            throw new IOException("Слишком много перенаправлений");
                        }
                        url = new URL(url, location);
                        continue;
                    }

                    if (status != HttpURLConnection.HTTP_OK) {
                        throw new IOException("HTTP " + status);
                    }
                    break;
                }

                long total = connection.getContentLengthLong();
                if (total <= 0) total = -1;

                if (apkFile.exists() && !apkFile.delete()) {
                    Log.w(TAG, "Не удалось удалить старый кеш-файл APK");
                }

                input = new BufferedInputStream(connection.getInputStream(), 16 * 1024);
                output = new FileOutputStream(apkFile);

                byte[] buffer = new byte[16 * 1024];
                long received = 0;
                int lastPercent = -1;
                int read;

                while ((read = input.read(buffer)) != -1) {
                    output.write(buffer, 0, read);
                    received += read;
                    if (total > 0) {
                        int percent = (int) Math.min(100, (received * 100) / total);
                        if (percent != lastPercent) {
                            lastPercent = percent;
                            emitProgress(percent);
                        }
                    }
                }

                output.flush();
                Log.i(TAG, "APK скачан: " + received + " байт");

                emitProgress(100);
                downloading = false;
                mainHandler.post(() -> onApkReady(apkFile));
            } catch (Exception e) {
                Log.e(TAG, "Ошибка загрузки обновления", e);
                downloading = false;
                emitError(String.valueOf(e.getMessage()));
            } finally {
                closeQuietly(input);
                closeQuietly(output);
                if (connection != null) connection.disconnect();
            }
        }
    }

    private static void closeQuietly(Closeable stream) {
        if (stream == null) return;
        try {
            stream.close();
        } catch (IOException ignored) {
            // ничего не делаем
        }
    }
}

