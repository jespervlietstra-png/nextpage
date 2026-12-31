package app.nextpage;

import android.annotation.SuppressLint;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Base64;
import android.view.ViewGroup;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import androidx.activity.ComponentActivity;
import androidx.activity.EdgeToEdge;
import androidx.activity.SystemBarStyle;
import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.annotation.Nullable;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.content.ContextCompat;
import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import org.json.JSONException;
import org.json.JSONObject;

import java.util.Collections;
import java.util.List;

/**
 * A window around the hosted Nextpage app, like the Windows program. The page plays
 * the books; PlaybackService gives the phone's media controls to it. The two talk
 * through "NextpageAndroid" in the page (see tellAndroid in src/main.ts).
 */
public class MainActivity extends ComponentActivity {
    private static @Nullable MainActivity current;
    /** A play button pressed before the page was ready; sent once it reports a book. */
    private static boolean pendingPlay;

    private WebView web;
    private @Nullable JavaScriptReplyProxy page;
    private @Nullable ValueCallback<Uri[]> fileCallback;

    private final ActivityResultLauncher<String[]> pickFiles =
            registerForActivityResult(new ActivityResultContracts.OpenMultipleDocuments(), this::filesPicked);
    private final ActivityResultLauncher<Uri> pickFolder =
            registerForActivityResult(new ActivityResultContracts.OpenDocumentTree(), this::folderPicked);

    /** Wi-Fi speakers; made when the page first asks for them. */
    private @Nullable Speakers speakers;
    /** A speaker search waiting for permission to use the home network. */
    private @Nullable JSONObject pendingScan;
    private static final String LOCAL_NETWORK = "android.permission.ACCESS_LOCAL_NETWORK";
    private final ActivityResultLauncher<String> askLocalNetwork =
            registerForActivityResult(new ActivityResultContracts.RequestPermission(), granted -> {
                JSONObject scan = pendingScan;
                pendingScan = null;
                if (scan == null) return;
                if (granted) speakers().handle(scan);
                else speakers().fail(scan, "Nextpage isn’t allowed to look for devices on your Wi-Fi. Allow “Nearby devices” for Nextpage in the phone’s settings to use Wi-Fi speakers.");
            });

    private Speakers speakers() {
        if (speakers == null) {
            speakers = new Speakers(this, message -> {
                if (page != null) page.postMessage(message.toString());
            }, WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_ARRAY_BUFFER));
        }
        return speakers;
    }

    /**
     * Keeps the phone awake for a moment after a button press. A few minutes into a
     * pause with the screen off, the phone sleeps: an earbud press wakes it only long
     * enough to hand "play" to the app, and it fell asleep again before the page had
     * started the book (it did so only once the app was opened). Released once the
     * page reports playing, when the sound itself keeps the phone awake.
     */
    private static @Nullable PowerManager.WakeLock pressWake;
    private static final long PRESS_WAKE_MS = 20_000;

    private static void stayAwakeForPress(Context context) {
        if (pressWake == null) {
            pressWake = ((PowerManager) context.getApplicationContext().getSystemService(Context.POWER_SERVICE))
                    .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Nextpage:button");
            pressWake.setReferenceCounted(false);
        }
        pressWake.acquire(PRESS_WAKE_MS);
    }

    private static void pressHandled() {
        if (pressWake != null && pressWake.isHeld()) pressWake.release();
    }

    /** Pass a button press to the page. Main thread. */
    static void send(String command, double value) {
        MainActivity activity = current;
        if (activity != null) stayAwakeForPress(activity);
        if (activity == null || activity.page == null) {
            if ("play".equals(command)) pendingPlay = true;
            return;
        }
        try {
            activity.page.postMessage(new JSONObject().put("cmd", command).put("value", value).toString());
        } catch (JSONException e) {
            // can't happen with these values
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(@Nullable Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        current = this;

        // The page draws under the status bar and the gesture bar, like in Chrome, and
        // keeps its controls clear of them itself (its --sat/--sab… sizes, see applySafeArea).
        // No grey band painted behind the gesture bar.
        EdgeToEdge.enable(this, SystemBarStyle.dark(Color.TRANSPARENT), SystemBarStyle.dark(Color.TRANSPARENT));
        if (android.os.Build.VERSION.SDK_INT >= 29) {
            getWindow().setNavigationBarContrastEnforced(false);
            getWindow().setStatusBarContrastEnforced(false);
        }
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(0xFF111111);
        ViewCompat.setOnApplyWindowInsetsListener(root, (view, insets) -> {
            Insets bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            Insets keyboard = insets.getInsets(WindowInsetsCompat.Type.ime());
            // Only the keyboard takes room away from the page.
            boolean typing = keyboard.bottom > bars.bottom;
            view.setPadding(0, 0, 0, typing ? keyboard.bottom : 0);
            float dp = getResources().getDisplayMetrics().density;
            safeArea = new float[] {bars.top / dp, bars.right / dp, typing ? 0 : bars.bottom / dp, bars.left / dp};
            applySafeArea();
            return WindowInsetsCompat.CONSUMED;
        });

        web = new WebView(this);
        web.setBackgroundColor(0xFF111111);
        root.addView(web, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);

        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        // Headphone and lock-screen buttons start the book while no one touches the screen.
        settings.setMediaPlaybackRequiresUserGesture(false);
        // Keep the page running at full speed while the app is in the background.
        web.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG || BuildConfig.WEB_DEBUG);

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if (isOwnOrigin(url)) return false;
                // Links to other sites open in the normal browser, never inside the app.
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, url));
                } catch (ActivityNotFoundException e) {
                    // nothing can open it
                }
                return true;
            }

            @Override
            public void onPageCommitVisible(WebView view, String url) {
                applySafeArea();
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                applySafeArea();
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                // The page crashed or was cleared for memory: start it again.
                ((ViewGroup) view.getParent()).removeView(view);
                view.destroy();
                page = null;
                recreate();
                return true;
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = callback;
                try {
                    // The library folder (the page's showDirectoryPicker). Android 17+ only.
                    if (android.os.Build.VERSION.SDK_INT >= 37 && params.getMode() == FileChooserParams.MODE_OPEN_FOLDER) {
                        pickFolder.launch(null);
                        return true;
                    }
                    // Any file: phones label audiobook files (.m4b) inconsistently; the page checks the names.
                    pickFiles.launch(new String[] {"*/*"});
                    return true;
                } catch (ActivityNotFoundException e) {
                    fileCallback = null;
                    return false;
                }
            }
        });

        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(web, "NextpageAndroid", Collections.singleton(BuildConfig.APP_ORIGIN),
                    (view, message, sourceOrigin, isMainFrame, replyProxy) -> {
                        if (!isMainFrame) return;
                        page = replyProxy;
                        // Raw bytes: a piece of the book for a speaker.
                        if (message.getType() == WebMessageCompat.TYPE_ARRAY_BUFFER) {
                            speakers().answer(message.getArrayBuffer());
                            return;
                        }
                        String data = message.getData();
                        if (data != null) fromPage(data);
                    });
        }

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                // Back goes back inside the app; at the start it leaves the app running, like the home button.
                if (web.canGoBack()) web.goBack();
                else moveTaskToBack(true);
            }
        });

        web.loadUrl(BuildConfig.APP_URL);
    }

    /** Top, right, bottom, left: room taken by the phone's bars, in CSS pixels. */
    private float[] safeArea = {0, 0, 0, 0};

    /**
     * Tell the page how much room the status bar and gesture bar take. In Chrome the
     * page reads this from env(safe-area-inset-*); the app's web view reports 0 there.
     */
    private void applySafeArea() {
        if (web == null) return;
        String[] names = {"--sat", "--sar", "--sab", "--sal"};
        StringBuilder js = new StringBuilder("(function(){var s=document.documentElement.style;");
        for (int i = 0; i < 4; i++) {
            js.append("s.setProperty('").append(names[i]).append("','").append(Math.round(safeArea[i] * 10) / 10f).append("px');");
        }
        web.evaluateJavascript(js.append("})()").toString(), null);
    }

    private static boolean isOwnOrigin(Uri url) {
        String scheme = url.getScheme();
        if ("blob".equals(scheme) || "data".equals(scheme) || "about".equals(scheme)) return true;
        String origin = scheme + "://" + url.getHost() + (url.getPort() != -1 ? ":" + url.getPort() : "");
        return BuildConfig.APP_ORIGIN.equals(origin);
    }

    private void fromPage(String data) {
        JSONObject m;
        try {
            m = new JSONObject(data);
        } catch (JSONException e) {
            return;
        }
        switch (m.optString("type")) {
            case "cast":
                // Android 17+: the home network needs the user's permission first.
                if ("scan".equals(m.optString("op")) && android.os.Build.VERSION.SDK_INT >= 37
                        && ContextCompat.checkSelfPermission(this, LOCAL_NETWORK) != PackageManager.PERMISSION_GRANTED) {
                    // The question can only be shown while the app is on screen (not from a locked phone).
                    if (!getLifecycle().getCurrentState().isAtLeast(androidx.lifecycle.Lifecycle.State.RESUMED)) {
                        speakers().fail(m, "Open Nextpage on your phone to allow it to find Wi-Fi speakers.");
                        return;
                    }
                    if (pendingScan != null) speakers().fail(pendingScan, "Still waiting for permission");
                    else askLocalNetwork.launch(LOCAL_NETWORK);
                    pendingScan = m;
                    return;
                }
                speakers().handle(m);
                break;
            case "castAnswer":
                speakers().answer(m);
                break;
            case "state": {
                PlaybackService.NowPlaying old = PlaybackService.now;
                PlaybackService.NowPlaying n = new PlaybackService.NowPlaying();
                n.id = m.optString("id");
                n.title = m.optString("title");
                n.author = m.optString("author");
                n.chapter = m.optString("chapter");
                n.playing = m.optBoolean("playing");
                n.position = m.optDouble("position", 0);
                n.duration = m.optDouble("duration", 0);
                n.rate = m.optDouble("rate", 1);
                n.at = SystemClock.elapsedRealtime();
                if (old != null && old.artFor.equals(n.id)) {
                    n.art = old.art;
                    n.artFor = old.artFor;
                }
                PlaybackService.now = n;
                PlaybackService.update(this);
                if (n.playing) pressHandled();
                if (pendingPlay) {
                    pendingPlay = false;
                    if (!n.playing) send("play", 0);
                }
                break;
            }
            case "art": {
                PlaybackService.NowPlaying n = PlaybackService.now;
                String id = m.optString("id");
                if (n == null || !n.id.equals(id)) return;
                n.art = decodeCover(m.optString("data"));
                n.artFor = id;
                PlaybackService.update(this);
                break;
            }
        }
    }

    /** A cover from the page (a data: address), shrunk to a size the lock screen uses. */
    private static @Nullable Bitmap decodeCover(String dataUrl) {
        int comma = dataUrl.indexOf(',');
        if (comma < 0) return null;
        try {
            byte[] bytes = Base64.decode(dataUrl.substring(comma + 1), Base64.DEFAULT);
            BitmapFactory.Options size = new BitmapFactory.Options();
            size.inJustDecodeBounds = true;
            BitmapFactory.decodeByteArray(bytes, 0, bytes.length, size);
            BitmapFactory.Options options = new BitmapFactory.Options();
            options.inSampleSize = 1;
            while (Math.max(size.outWidth, size.outHeight) / (options.inSampleSize * 2) >= 512) options.inSampleSize *= 2;
            return BitmapFactory.decodeByteArray(bytes, 0, bytes.length, options);
        } catch (IllegalArgumentException e) {
            return null;
        }
    }

    private void filesPicked(List<Uri> uris) {
        if (fileCallback == null) return;
        fileCallback.onReceiveValue(uris == null || uris.isEmpty() ? null : uris.toArray(new Uri[0]));
        fileCallback = null;
    }

    private void folderPicked(@Nullable Uri folder) {
        if (fileCallback == null) return;
        if (folder != null) {
            // Keep the access after the app is closed, so the page's remembered folder still opens.
            try {
                getContentResolver().takePersistableUriPermission(folder, Intent.FLAG_GRANT_READ_URI_PERMISSION);
            } catch (SecurityException e) {
                // this picker can't give lasting access; it works until the app is closed
            }
        }
        fileCallback.onReceiveValue(folder == null ? null : new Uri[] {folder});
        fileCallback = null;
    }

    @Override
    protected void onResume() {
        super.onResume();
        // A permission question that never showed (the phone was locked): ask again next time.
        if (pendingScan != null && ContextCompat.checkSelfPermission(this, LOCAL_NETWORK) != PackageManager.PERMISSION_GRANTED
                && !isChangingConfigurations() && getLifecycle().getCurrentState().isAtLeast(androidx.lifecycle.Lifecycle.State.RESUMED)) {
            JSONObject stale = pendingScan;
            pendingScan = null;
            speakers().fail(stale, "Open the speaker list again to allow Nextpage to find Wi-Fi speakers.");
        }
    }

    @Override
    protected void onDestroy() {
        if (current == this) current = null;
        // Closed for good (not just turned): the book stops and the controls go.
        if (isFinishing()) {
            PlaybackService.shutDown();
            if (speakers != null) speakers.stop();
        }
        web.destroy();
        super.onDestroy();
    }
}
