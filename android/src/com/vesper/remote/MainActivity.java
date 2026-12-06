package com.vesper.remote;

import android.app.Activity;
import android.app.DownloadManager;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Bundle;
import android.os.Environment;
import android.speech.RecognizerIntent;
import android.speech.tts.TextToSpeech;
import android.speech.tts.Voice;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Locale;

/**
 * The VESPER phone app.
 *
 * It is a frame around the interface the PC serves. The app holds only three
 * things of its own: the PC's address, the phone's ears and voice (speech in,
 * speech out, through Android's own engines), and the hand-off of downloads to
 * the system. Everything else — the screens, the pairing, the files — comes
 * from the PC, so changing VESPER there changes him here without a new app.
 *
 * It will only ever show two places: its own built-in connection screen, and
 * the one PC address the owner typed. Any other link opens in the browser,
 * where it cannot reach the helper below.
 */
public class MainActivity extends Activity {
    private static final String SETUP = "file:///android_asset/setup.html";
    private static final int ASK_SPEECH = 1;
    private static final int ASK_FILES = 2;

    private WebView web;
    private SharedPreferences prefs;
    private TextToSpeech voice;
    private boolean voiceReady;
    private ValueCallback<Uri[]> picking;
    /** Where the page is right now; read from the helper's own thread. */
    private volatile String here = SETUP;

    private String server() {
        return prefs.getString("server", "");
    }

    /** True for a page on the saved PC address and nothing else. */
    private boolean onServer(String url) {
        String base = server();
        if (base.isEmpty() || url == null) return false;
        Uri a = Uri.parse(base);
        Uri b = Uri.parse(url);
        return a.getScheme() != null && a.getScheme().equals(b.getScheme())
                && a.getHost() != null && a.getHost().equalsIgnoreCase(b.getHost())
                && a.getPort() == b.getPort();
    }

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        prefs = getSharedPreferences("vesper", MODE_PRIVATE);

        web = new WebView(this);
        web.setBackgroundColor(0xFF01060C);
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowContentAccess(false);
        s.setAllowFileAccess(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setSupportMultipleWindows(false);

        web.addJavascriptInterface(new Helper(), "Android");

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String url = request.getUrl().toString();
                if (url.startsWith(SETUP) || onServer(url)) return false;
                // Anything else is somebody else's page: hand it to the browser.
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, request.getUrl()));
                } catch (ActivityNotFoundException ignored) {
                    // No browser: nothing to do.
                }
                return true;
            }

            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap icon) {
                here = url == null ? "" : url;
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                // Only when the page itself failed to load — the PC is off,
                // or Tailscale is. Show the connection screen, with why.
                if (request.isForMainFrame() && !request.getUrl().toString().startsWith(SETUP)) {
                    view.loadUrl(SETUP + "?error=1");
                }
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (picking != null) picking.onReceiveValue(null);
                picking = callback;
                Intent pick = new Intent(Intent.ACTION_GET_CONTENT);
                pick.addCategory(Intent.CATEGORY_OPENABLE);
                pick.setType("*/*");
                pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                try {
                    startActivityForResult(Intent.createChooser(pick, "Send to the PC"), ASK_FILES);
                } catch (ActivityNotFoundException e) {
                    picking = null;
                    return false;
                }
                return true;
            }
        });

        voice = new TextToSpeech(this, status -> {
            if (status != TextToSpeech.SUCCESS) return;
            voiceReady = true;
            voice.setLanguage(Locale.UK);
            voice.setSpeechRate(0.96f);
            voice.setPitch(0.92f);
            try {
                // Google's British male voices, best first. If none is
                // installed the phone's default British voice is used.
                String[] wanted = {"en-gb-x-rjs", "en-gb-x-gbd", "en-gb-x-gbb"};
                Voice chosen = null;
                int rank = wanted.length;
                for (Voice v : voice.getVoices()) {
                    if (v.isNetworkConnectionRequired()) continue;
                    String name = v.getName().toLowerCase(Locale.ROOT);
                    for (int i = 0; i < rank; i++) {
                        if (name.startsWith(wanted[i])) {
                            chosen = v;
                            rank = i;
                        }
                    }
                }
                if (chosen != null) voice.setVoice(chosen);
            } catch (Exception ignored) {
                // Some speech engines cannot list their voices.
            }
        });

        String saved = server();
        web.loadUrl(saved.isEmpty() ? SETUP : saved);
    }

    private void js(String code) {
        runOnUiThread(() -> web.evaluateJavascript(code, null));
    }

    /** What the page may ask of the phone. Kept deliberately small. */
    private class Helper {
        @JavascriptInterface
        public String getServer() {
            return server();
        }

        /** Only the built-in connection screen may set where the app points. */
        @JavascriptInterface
        public void setServer(String url) {
            if (!here.startsWith(SETUP) || url == null) return;
            if (!url.matches("(?i)^https?://[a-z0-9.-]+(:\\d{1,5})?$")) return;
            prefs.edit().putString("server", url).apply();
            runOnUiThread(() -> web.loadUrl(url));
        }

        /** Back to the connection screen, to change the address. */
        @JavascriptInterface
        public void changeServer() {
            runOnUiThread(() -> web.loadUrl(SETUP));
        }

        @JavascriptInterface
        public void listen() {
            runOnUiThread(() -> {
                Intent ask = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
                ask.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
                ask.putExtra(RecognizerIntent.EXTRA_PROMPT, "Speak to VESPER");
                try {
                    if (voiceReady) voice.stop();
                    startActivityForResult(ask, ASK_SPEECH);
                } catch (ActivityNotFoundException e) {
                    Toast.makeText(MainActivity.this, "This phone has no speech recognition installed.", Toast.LENGTH_LONG).show();
                    js("window.vesperListenEnded && window.vesperListenEnded()");
                }
            });
        }

        @JavascriptInterface
        public void speak(String text) {
            if (!voiceReady || text == null) return;
            String said = text.length() > 3500 ? text.substring(0, 3500) : text;
            voice.speak(said, TextToSpeech.QUEUE_FLUSH, null, "vesper");
        }

        @JavascriptInterface
        public void stopSpeaking() {
            if (voiceReady) voice.stop();
        }

        /** Hand one ticketed download from the PC to Android's downloader. */
        @JavascriptInterface
        public void download(String url, String name) {
            if (url == null || !onServer(url)) return;
            Uri uri = Uri.parse(url);
            if (uri.getPath() == null || !uri.getPath().startsWith("/dl/")) return;
            String file = name == null ? "download" : name.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_");
            if (file.isEmpty()) file = "download";
            try {
                DownloadManager.Request req = new DownloadManager.Request(uri);
                req.setTitle(file);
                req.setDescription("From your PC");
                req.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, file);
                ((DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE)).enqueue(req);
            } catch (Exception e) {
                runOnUiThread(() -> Toast.makeText(MainActivity.this, "The download could not start.", Toast.LENGTH_LONG).show());
            }
        }
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == ASK_SPEECH) {
            String heard = "";
            if (result == RESULT_OK && data != null) {
                ArrayList<String> said = data.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS);
                if (said != null && !said.isEmpty()) heard = said.get(0);
            }
            js(heard.isEmpty()
                    ? "window.vesperListenEnded && window.vesperListenEnded()"
                    : "window.vesperHeard && window.vesperHeard(" + JSONObject.quote(heard) + ")");
        } else if (request == ASK_FILES && picking != null) {
            Uri[] chosen = null;
            if (result == RESULT_OK && data != null) {
                if (data.getClipData() != null) {
                    int n = data.getClipData().getItemCount();
                    chosen = new Uri[n];
                    for (int i = 0; i < n; i++) chosen[i] = data.getClipData().getItemAt(i).getUri();
                } else if (data.getData() != null) {
                    chosen = new Uri[]{data.getData()};
                }
            }
            picking.onReceiveValue(chosen);
            picking = null;
        }
    }

    @Override
    public void onBackPressed() {
        // The page closes whatever is on top first; only when it has nothing
        // left to close does Back leave the app.
        web.evaluateJavascript("(window.vesperBack && window.vesperBack()) ? 'y' : 'n'", value -> {
            if (value == null || !value.contains("y")) moveTaskToBack(true);
        });
    }

    @Override
    protected void onDestroy() {
        if (voice != null) voice.shutdown();
        super.onDestroy();
    }
}
