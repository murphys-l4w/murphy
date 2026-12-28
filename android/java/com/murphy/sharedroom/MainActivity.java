package com.murphy.sharedroom;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.PendingIntent;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Insets;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import android.provider.Settings;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.SslErrorHandler;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URISyntaxException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Murphy for Android - a thin native shell around the shared-room site.
 * The room itself (sync, YouTube player, voice) stays on the web side; this
 * activity provides a full-screen WebView, microphone permissions, and bridges
 * the web player to a native media session for background playback.
 */
public class MainActivity extends Activity {
    private static final String START_URL = "https://murphysl4w.rf.gd/";
    private static final int REQ_MIC = 1001;
    private static final int REQ_NOTIFICATIONS = 1002;
    private static final int REQ_BG_PLAY = 1003;
    private static final int BG = 0xFF09090B;
    private static final long SPLASH_TIMEOUT_MS = 8000;
    private static final String BG_PERM_KEY = "bg_play_perm_granted";
    /**
     * Bump on every release: InfinityFree serves index.html with a 30-day cache,
     * so a stale WebView cache would keep showing an old version of the site.
     */
    private static final int CACHE_GENERATION = 6;

    /** Mirrors the web player into the native media session and drives it back. */
    private static final String BRIDGE_JS =
            "(function(){"
                    + "if(window.__murphyNativeHooked)return;window.__murphyNativeHooked=true;"
                    + "var last='';"
                    + "function snap(){var t=(typeof S!=='undefined'&&S.current)?S.current:null;"
                    + "return{title:t?(t.title||''):'',artist:t?(t.artist||''):'',album:t?(t.album||''):'',"
                    + "cover:t?(t.cover||''):'',playing:(typeof ytPlaying!=='undefined')?!!ytPlaying:false,"
                    + "pos:(typeof getPos==='function')?Math.round(getPos()):0,"
                    + "dur:(typeof getDur==='function')?Math.round(getDur()):0};}"
                    + "setInterval(function(){try{var s=JSON.stringify(snap());"
                    + "if(s!==last){last=s;MurphyNative.update(s);}}catch(e){}},1000);"
                    + "window.__murphyCommand=function(c){try{"
                    + "var now=Date.now();"
                    + "if((c==='play'||c==='pause')&&window.__mCmdAt&&now-window.__mCmdAt<800)return;"
                    + "if(c==='play'||c==='pause')window.__mCmdAt=now;"
                    + "var s=-1;try{s=(typeof ytPlayer!=='undefined'&&ytPlayer&&ytPlayer.getPlayerState)?ytPlayer.getPlayerState():-1;}catch(e){}"
                    + "var on=s>=0?(s===1||s===3):((typeof ytPlaying!=='undefined')?!!ytPlaying:false);"
                    + "if(c==='play'){if(!on)document.querySelector('[data-act=\"play\"]').click();}"
                    + "else if(c==='pause'){if(on)document.querySelector('[data-act=\"play\"]').click();}"
                    + "else if(c==='next'){document.querySelector('[data-act=\"next\"]').click();}"
                    + "else if(c==='prev'){document.querySelector('[data-act=\"prev\"]').click();}"
                    + "else if(c.indexOf('seek:')===0){var v=parseFloat(c.slice(5)),"
                    + "d=(typeof getDur==='function')?getDur():0;"
                    + "if(d>0){var el=document.querySelector('#seek');"
                    + "el.value=Math.max(0,Math.min(1000,v/d*1000));"
                    + "el.dispatchEvent(new Event('change',{bubbles:true}));}}"
                    + "}catch(e){}};"
                    + "var of=window.fetch;"
                    + "if(of){window.fetch=function(i,init){"
                    + "var u=typeof i==='string'?i:(i&&i.url)||'';"
                    + "var isApi=u.indexOf('api/sync.php')!==-1;"
                    + "return of.call(window,i,init).then(function(r){"
                    + "var ct=(r.headers&&r.headers.get('content-type'))||'';"
                    + "if(!isApi||ct.indexOf('text/html')===-1)return r;"
                    + "try{MurphyNative.refreshChallenge();}catch(e){return r;}"
                    + "return new Promise(function(res){setTimeout(res,3000);})"
                    + ".then(function(){return of.call(window,i,init);});"
                    + "});}}"
                    + "})();";

    private FrameLayout root;
    private WebView webView;
    private View splash;
    private boolean pageVisible;
    private boolean resumed;
    private boolean askedNotifications;
    private PermissionRequest pendingMicRequest;
    private Object backCallback;

    private PlaybackService.LocalBinder playback;
    private boolean serviceBound;
    private boolean serviceBinding;
    private JSONObject lastPlayerState;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private View updateBanner;
    private boolean updateChecked;
    private String pendingUpdateUrl;
    private View bgPermGate;
    private boolean bgPermAwaitingResponse;

    private final ServiceConnection playbackConnection = new ServiceConnection() {
        @Override
        public void onServiceConnected(ComponentName name, IBinder service) {
            serviceBinding = false;
            serviceBound = true;
            playback = (PlaybackService.LocalBinder) service;
            playback.get().setCommandSink(MainActivity.this::sendPlayerCommand);
            if (lastPlayerState != null) {
                playback.get().update(lastPlayerState);
            }
        }

        @Override
        public void onServiceDisconnected(ComponentName name) {
            playback = null;
            serviceBound = false;
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        root = new FrameLayout(this);
        root.setBackgroundColor(BG);
        setContentView(root);

        applyWindow();
        applyInsets();
        buildWebView();
        clearStaleCache();
        buildSplash();
        registerBack();

        SharedPreferences shellPrefs = getSharedPreferences("shell", MODE_PRIVATE);
        boolean bgPermGranted = shellPrefs.getBoolean(BG_PERM_KEY, false);
        if (!bgPermGranted) {
            buildBgPermGate();
        } else {
            proceedToRoom(false, savedInstanceState);
        }
    }

    private void proceedToRoom(boolean allowed, Bundle savedInstanceState) {
        SharedPreferences shellPrefs = getSharedPreferences("shell", MODE_PRIVATE);
        shellPrefs.edit().putBoolean(BG_PERM_KEY, true).apply();

        if (bgPermGate != null) {
            bgPermGate.animate().alpha(0f).setDuration(200)
                    .withEndAction(() -> root.removeView(bgPermGate)).start();
            bgPermGate = null;
        }
        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState);
        } else {
            webView.loadUrl(START_URL);
        }
        root.postDelayed(this::revealPage, SPLASH_TIMEOUT_MS);
        bgPermAwaitingResponse = false;

        if (allowed && Build.VERSION.SDK_INT >= 33) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_BG_PLAY);
            bgPermAwaitingResponse = true;
        }
    }

    private void applyWindow() {
        Window window = getWindow();
        if (Build.VERSION.SDK_INT < 35) {
            window.setStatusBarColor(BG);
            window.setNavigationBarColor(BG);
        }
        if (Build.VERSION.SDK_INT >= 30) {
            window.setDecorFitsSystemWindows(false);
        }
    }

    /** Keeps content clear of the status bar, navigation bar, cutouts and keyboard in every orientation. */
    private void applyInsets() {
        if (Build.VERSION.SDK_INT < 30) {
            return;
        }
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            Insets bars = insets.getInsets(WindowInsets.Type.systemBars()
                    | WindowInsets.Type.displayCutout());
            Insets ime = insets.getInsets(WindowInsets.Type.ime());
            view.setPadding(bars.left, bars.top, bars.right, Math.max(bars.bottom, ime.bottom));
            return insets;
        });
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void buildWebView() {
        webView = new WebView(this);
        webView.setBackgroundColor(BG);
        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
        webView.setVerticalScrollBarEnabled(false);
        webView.setHorizontalScrollBarEnabled(false);
        webView.setAlpha(pageVisible ? 1f : 0f);
        if (Build.VERSION.SDK_INT >= 26) {
            // Keep the renderer alive at full priority when the app goes to the background,
            // so room sync and audio do not get throttled or killed.
            webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
        }

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setOffscreenPreRaster(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        // The site brings its own dark theme - never let WebView force darken it.
        if (Build.VERSION.SDK_INT >= 33) {
            settings.setAlgorithmicDarkeningAllowed(false);
        } else if (Build.VERSION.SDK_INT >= 29) {
            settings.setForceDark(WebSettings.FORCE_DARK_OFF);
        }
        // YouTube refuses to play inside a plain WebView user agent; present a
        // normal Chrome-like UA while keeping the real engine underneath.
        settings.setUserAgentString(settings.getUserAgentString()
                .replace("; wv", "")
                .replaceAll("Version/\\d+\\.\\d+ ", "") + " MurphyApp/4.0");

        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        cookies.setAcceptThirdPartyCookies(webView, true);

        webView.addJavascriptInterface(new NativeBridge(), "MurphyNative");
        webView.setWebViewClient(new RoomClient());
        webView.setWebChromeClient(new RoomChrome());
        root.addView(webView, 0, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    /** Drops the WebView's HTTP cache once per app release so the site is never shown stale. */
    private void clearStaleCache() {
        SharedPreferences prefs = getSharedPreferences("shell", MODE_PRIVATE);
        if (prefs.getInt("cacheGeneration", 0) != CACHE_GENERATION) {
            webView.clearCache(true);
            prefs.edit().putInt("cacheGeneration", CACHE_GENERATION).apply();
        }
    }

    /** Matches the site's CLI look: monospace, white on black. */
    private void buildSplash() {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);

        TextView prompt = new TextView(this);
        prompt.setText("$ murphy");
        prompt.setTypeface(Typeface.MONOSPACE);
        prompt.setTextColor(Color.WHITE);
        prompt.setTextSize(26);
        box.addView(prompt);

        TextView sub = new TextView(this);
        sub.setText("one shared room, for the two of you");
        sub.setTypeface(Typeface.MONOSPACE);
        sub.setTextColor(0xFF71717A);
        sub.setTextSize(13);
        sub.setPadding(0, dp(10), 0, 0);
        box.addView(sub);

        splash = box;
        root.addView(box, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        box.setAlpha(0f);
        box.animate().alpha(1f).setDuration(250).start();
    }

    /** First-run gate: asks for the notification permission that lets Murphy keep
     *  playing with the screen off. Shown once, then saved in SharedPreferences. */
    private void buildBgPermGate() {
        LinearLayout gate = new LinearLayout(this);
        gate.setOrientation(LinearLayout.VERTICAL);
        gate.setGravity(Gravity.CENTER);
        gate.setBackgroundColor(BG);

        TextView prompt = new TextView(this);
        prompt.setText("$ murphy background-play");
        prompt.setTypeface(Typeface.MONOSPACE);
        prompt.setTextColor(Color.WHITE);
        prompt.setTextSize(22);
        gate.addView(prompt);

        TextView body = new TextView(this);
        body.setText("Let Murphy keep playing when your screen is off or you switch apps.\nIt needs to show a small notification while music plays.");
        body.setTypeface(Typeface.MONOSPACE);
        body.setTextColor(0xFF71717A);
        body.setTextSize(13);
        body.setLineSpacing(4, 1.2f);
        body.setPadding(0, dp(24), 0, dp(28));
        gate.addView(body);

        LinearLayout buttons = new LinearLayout(this);
        buttons.setOrientation(LinearLayout.HORIZONTAL);
        buttons.setGravity(Gravity.CENTER);

        TextView allow = new TextView(this);
        allow.setText("allow background play");
        allow.setTextColor(0xFF09090B);
        allow.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        allow.setTextSize(13);
        GradientDrawable pill = new GradientDrawable();
        pill.setColor(0xFFFFFFFF);
        pill.setCornerRadius(dp(99));
        allow.setBackground(pill);
        allow.setPadding(dp(20), dp(12), dp(20), dp(12));
        allow.setOnClickListener(v -> {
            if (Build.VERSION.SDK_INT >= 33) {
                bgPermAwaitingResponse = true;
                requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_BG_PLAY);
            } else {
                proceedToRoom(true, null);
            }
        });
        buttons.addView(allow);

        TextView notNow = new TextView(this);
        notNow.setText("not now");
        notNow.setTextColor(0xFFA1A1AA);
        notNow.setTypeface(Typeface.MONOSPACE);
        notNow.setTextSize(13);
        notNow.setPadding(dp(24), 0, 0, 0);
        notNow.setOnClickListener(v -> proceedToRoom(false, null));
        buttons.addView(notNow);

        gate.addView(buttons);

        root.addView(gate, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        bgPermGate = gate;
    }

    /** Crossfades the splash out and the page in. Safe to call more than once. */
    private void revealPage() {
        if (pageVisible) {
            return;
        }
        pageVisible = true;
        if (webView != null) {
            webView.animate().alpha(1f).setDuration(200).start();
        }
        if (splash != null && splash.getVisibility() == View.VISIBLE) {
            splash.animate().alpha(0f).setDuration(200)
                    .withEndAction(() -> splash.setVisibility(View.GONE)).start();
        }
    }

    private void showOfflinePage() {
        String html = "<!doctype html><meta name='viewport' content='width=device-width,initial-scale=1'>"
                + "<body style='background:#09090b;color:#e4e4e7;font-family:ui-monospace,monospace;"
                + "display:flex;align-items:center;justify-content:center;height:100vh;margin:0;text-align:center'>"
                + "<div><h2 style='font-weight:600'>Can't reach the room</h2>"
                + "<p style='color:#a1a1aa'>Check your connection and try again.</p>"
                + "<p><a href='" + START_URL + "' style='color:#fff'>Retry</a></p></div></body>";
        webView.loadDataWithBaseURL(START_URL, html, "text/html", "utf-8", null);
        revealPage();
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private final class NativeBridge {
        @JavascriptInterface
        public void update(String json) {
            runOnUiThread(() -> onPlayerState(json));
        }

        @JavascriptInterface
        public void refreshChallenge() {
            runOnUiThread(MainActivity.this::refreshChallengeCookie);
        }
    }

    /** Re-solves InfinityFree's challenge and stores a fresh __test cookie for the WebView. */
    private void refreshChallengeCookie() {
        if (webView == null) {
            return;
        }
        final String userAgent = webView.getSettings().getUserAgentString();
        worker.execute(() -> {
            final String value = ChallengeSolver.solve(userAgent);
            if (value == null) {
                return;
            }
            runOnUiThread(() -> {
                CookieManager cookies = CookieManager.getInstance();
                cookies.setCookie(ChallengeSolver.SITE, "__test=" + value + "; path=/; max-age=21600");
                cookies.flush();
            });
        });
    }

    private void onPlayerState(String json) {
        try {
            JSONObject state = new JSONObject(json);
            lastPlayerState = state;
            if (state.optBoolean("playing")) {
                ensurePlaybackService();
            }
            if (playback != null) {
                playback.get().update(state);
            }
        } catch (JSONException ignored) {
        }
    }

    private void ensurePlaybackService() {
        if (serviceBound || serviceBinding) {
            return;
        }
        if (Build.VERSION.SDK_INT >= 33 && !askedNotifications && resumed
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            askedNotifications = true;
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_NOTIFICATIONS);
        }
        serviceBinding = true;
        Intent intent = new Intent(this, PlaybackService.class);
        try {
            if (Build.VERSION.SDK_INT >= 26) {
                startForegroundService(intent);
            } else {
                startService(intent);
            }
        } catch (Exception ignored) {
            // Background start restrictions - the bound service below still works.
        }
        try {
            if (!bindService(intent, playbackConnection, Context.BIND_AUTO_CREATE)) {
                serviceBinding = false;
            }
        } catch (Exception e) {
            serviceBinding = false;
        }
    }

    private void sendPlayerCommand(String command) {
        if (webView == null) {
            return;
        }
        webView.evaluateJavascript(
                "window.__murphyCommand && __murphyCommand(" + JSONObject.quote(command) + ")", null);
    }

    /* ── in-app updates ────────────────────────────────────────── */

    private long installedVersionCode() {
        try {
            PackageInfo info = getPackageManager().getPackageInfo(getPackageName(), 0);
            return Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode;
        } catch (Exception e) {
            return 0;
        }
    }

    private void checkForUpdates() {
        if (updateChecked || webView == null) {
            return;
        }
        updateChecked = true;
        final String userAgent = webView.getSettings().getUserAgentString();
        final long current = installedVersionCode();
        worker.execute(() -> {
            JSONObject info = Updater.fetchManifest(userAgent);
            if (info == null || info.optInt("versionCode") <= current) {
                return;
            }
            runOnUiThread(() -> showUpdateBanner(info));
        });
    }

    private void showUpdateBanner(JSONObject info) {
        if (updateBanner != null || isFinishing()) {
            return;
        }
        final String version = info.optString("versionName", "a new version");
        final String url = info.optString("url", "");
        if (!url.startsWith("https://")) {
            return;
        }

        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setPadding(dp(12), dp(8), dp(8), dp(8));
        GradientDrawable background = new GradientDrawable();
        background.setColor(0xFF121214);
        background.setCornerRadius(dp(14));
        background.setStroke(dp(1), 0xFF3F3F46);
        bar.setBackground(background);
        bar.setElevation(dp(10));

        TextView label = new TextView(this);
        label.setText("↑ murphy " + version + " available");
        label.setTextColor(Color.WHITE);
        label.setTypeface(Typeface.MONOSPACE);
        label.setTextSize(12);
        bar.addView(label, new LinearLayout.LayoutParams(0,
                ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        TextView install = new TextView(this);
        install.setText("install");
        install.setTextColor(0xFF09090B);
        install.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        install.setTextSize(12);
        GradientDrawable pill = new GradientDrawable();
        pill.setColor(0xFFFFFFFF);
        pill.setCornerRadius(dp(99));
        install.setBackground(pill);
        install.setPadding(dp(12), dp(6), dp(12), dp(6));
        install.setOnClickListener(v -> startUpdate(url));
        bar.addView(install);

        TextView dismiss = new TextView(this);
        dismiss.setText("×");
        dismiss.setTextColor(0xFFA1A1AA);
        dismiss.setTextSize(16);
        dismiss.setPadding(dp(12), dp(4), dp(6), dp(4));
        dismiss.setOnClickListener(v -> {
            root.removeView(bar);
            updateBanner = null;
        });
        bar.addView(dismiss);

        FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.BOTTOM);
        params.setMargins(dp(12), dp(12), dp(12), dp(12));
        root.addView(bar, params);
        updateBanner = bar;
    }

    private void startUpdate(String url) {
        if (Build.VERSION.SDK_INT >= 26 && !getPackageManager().canRequestPackageInstalls()) {
            pendingUpdateUrl = url;
            try {
                startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getPackageName())));
            } catch (Exception ignored) {
                pendingUpdateUrl = null;
            }
            return;
        }
        installUpdate(url);
    }

    private void installUpdate(String url) {
        if (webView == null) {
            return;
        }
        final String userAgent = webView.getSettings().getUserAgentString();
        Toast.makeText(this, "downloading update…", Toast.LENGTH_SHORT).show();
        worker.execute(() -> {
            PackageInstaller installer = getPackageManager().getPackageInstaller();
            int sessionId = -1;
            try {
                PackageInstaller.SessionParams params = new PackageInstaller.SessionParams(
                        PackageInstaller.SessionParams.MODE_FULL_INSTALL);
                sessionId = installer.createSession(params);
                try (PackageInstaller.Session session = installer.openSession(sessionId)) {
                    try (InputStream in = Updater.openApk(url, userAgent);
                         OutputStream out = session.openWrite("murphy-update", 0, -1)) {
                        if (in == null) {
                            throw new IOException("download failed");
                        }
                        byte[] buffer = new byte[65536];
                        int n;
                        while ((n = in.read(buffer)) != -1) {
                            out.write(buffer, 0, n);
                        }
                        session.fsync(out);
                    }
                    PendingIntent status = PendingIntent.getBroadcast(this, sessionId,
                            new Intent(this, InstallReceiver.class),
                            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_MUTABLE);
                    session.commit(status.getIntentSender());
                }
            } catch (Exception e) {
                if (sessionId != -1) {
                    try {
                        installer.abandonSession(sessionId);
                    } catch (Exception ignored) {
                    }
                }
                runOnUiThread(() -> Toast.makeText(this, "update failed", Toast.LENGTH_LONG).show());
            }
        });
    }

    @Override
    protected void onResume() {
        super.onResume();
        resumed = true;
        if (pendingUpdateUrl != null
                && (Build.VERSION.SDK_INT < 26 || getPackageManager().canRequestPackageInstalls())) {
            String url = pendingUpdateUrl;
            pendingUpdateUrl = null;
            installUpdate(url);
        }
    }

    @Override
    protected void onPause() {
        resumed = false;
        super.onPause();
    }

    private final class RoomClient extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri url = request.getUrl();
            String scheme = url.getScheme();
            if ("http".equals(scheme) || "https".equals(scheme)) {
                // Keep the room, catalogue pages and the YouTube embed inside the app.
                return false;
            }
            openExternal(url);
            return true;
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            view.evaluateJavascript(BRIDGE_JS, null);
            revealPage();
            checkForUpdates();
        }

        @Override
        public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
            handler.cancel();
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            if (request.isForMainFrame()) {
                showOfflinePage();
            }
        }

        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            // The old WebView is unusable once its renderer dies; rebuild it instead of crashing.
            if (view == webView) {
                root.removeView(view);
                view.destroy();
                pageVisible = false;
                buildWebView();
                webView.setAlpha(1f);
                webView.loadUrl(START_URL);
                Toast.makeText(MainActivity.this, "Player restarted", Toast.LENGTH_SHORT).show();
            }
            return true;
        }
    }

    private void openExternal(Uri url) {
        Intent intent;
        if ("intent".equals(url.getScheme())) {
            try {
                intent = Intent.parseUri(url.toString(), Intent.URI_INTENT_SCHEME);
            } catch (URISyntaxException e) {
                return;
            }
        } else {
            intent = new Intent(Intent.ACTION_VIEW, url);
        }
        try {
            startActivity(intent);
        } catch (Exception ignored) {
        }
    }

    private final class RoomChrome extends WebChromeClient {
        @Override
        public void onPermissionRequest(final PermissionRequest request) {
            boolean wantsAudio = false;
            for (String resource : request.getResources()) {
                if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resource)) {
                    wantsAudio = true;
                }
            }
            if (!wantsAudio) {
                request.deny();
                return;
            }
            if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
            } else {
                if (pendingMicRequest != null) {
                    pendingMicRequest.deny();   // a newer request supersedes the pending one
                }
                pendingMicRequest = request;
                requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQ_MIC);
            }
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_MIC) {
            PermissionRequest request = pendingMicRequest;
            pendingMicRequest = null;
            if (request == null) {
                return;
            }
            if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
                request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
            } else {
                request.deny();
            }
        }
        if (requestCode == REQ_BG_PLAY && bgPermAwaitingResponse) {
            bgPermAwaitingResponse = false;
            proceedToRoom(grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED, null);
        }
    }

    private void registerBack() {
        if (Build.VERSION.SDK_INT >= 33) {
            android.window.OnBackInvokedCallback callback = this::handleBack;
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, callback);
            backCallback = callback;
        }
    }

    private void handleBack() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            finish();
        }
    }

    @SuppressWarnings("deprecation")
    @Override
    public void onBackPressed() {
        if (Build.VERSION.SDK_INT < 33) {
            handleBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (webView != null) {
            webView.saveState(outState);
        }
    }

    @Override
    protected void onDestroy() {
        worker.shutdownNow();
        if (serviceBound) {
            try {
                unbindService(playbackConnection);
            } catch (Exception ignored) {
            }
            serviceBound = false;
        }
        stopService(new Intent(this, PlaybackService.class));

        if (Build.VERSION.SDK_INT >= 33 && backCallback != null) {
            getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(
                    (android.window.OnBackInvokedCallback) backCallback);
        }
        if (webView != null) {
            webView.stopLoading();
            root.removeView(webView);
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
