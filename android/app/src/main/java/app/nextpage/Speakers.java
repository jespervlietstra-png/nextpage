package app.nextpage;

import android.content.Context;
import android.net.wifi.WifiManager;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.util.Base64;
import android.util.Log;

import androidx.annotation.Nullable;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Playing on Wi-Fi speakers from the phone: the same as electron/cast.cjs in the
 * Windows program, for UPnP players (Sonos / IKEA Symfonisk and most network
 * speakers). Google Cast TVs are not supported here.
 *
 * The speaker fetches the audio itself, so this also runs a small web server on the
 * home network that hands out the book being played. The page holds the files, so
 * the server asks it for each piece (see src/androidCast.ts).
 *
 * Everything public runs on the main thread; network work happens on background threads.
 */
final class Speakers {
    /** Sends a message to the page (main thread). */
    interface Page {
        void post(JSONObject message);
    }

    private static final String TAG = "NextpageSpeakers";
    private static final String AVT = "urn:schemas-upnp-org:service:AVTransport:1";
    private static final String RC = "urn:schemas-upnp-org:service:RenderingControl:1";
    private static final int CHUNK = 512 * 1024;
    private static final long POLL_MS = 1000;
    /** How long a paused speaker keeps the phone awake for its own play button. */
    private static final long PAUSE_HOLD_MINUTES = 60;

    private final Context context;
    private final Page page;
    private final boolean binary;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService net = Executors.newCachedThreadPool();
    private final Map<String, Device> devices = new ConcurrentHashMap<>();
    private final Map<Integer, CompletableFuture<Object>> asks = new ConcurrentHashMap<>();
    private final AtomicInteger nextAsk = new AtomicInteger(1);

    private volatile @Nullable Session session;
    private volatile @Nullable Item item;
    private @Nullable ServerSocket server;
    private @Nullable PowerManager.WakeLock wake;
    private @Nullable WifiManager.WifiLock wifi;

    Speakers(Context context, Page page, boolean binary) {
        this.context = context.getApplicationContext();
        this.page = page;
        this.binary = binary;
    }

    private static final class Device {
        String id, name, icon, host, avtUrl, rcUrl;
        boolean sonos;
        long seen;
    }

    /** The book being served. */
    private static final class Item {
        String token, type, ext;
        long size;
        boolean streamed;
    }

    // ---------- requests from the page ----------

    /** A request from the page ({type: 'cast', op, req, …}); answered with {cast: 'reply', req, ok, …}. */
    void handle(JSONObject m) {
        int req = m.optInt("req");
        String op = m.optString("op");
        Log.i(TAG, op + "…");
        net.execute(() -> {
            try {
                Object result = run(op, m);
                Log.i(TAG, op + ": done");
                reply(req, true, result, null);
            } catch (Exception e) {
                Log.w(TAG, op + ": " + e);
                reply(req, false, null, e.getMessage() != null ? e.getMessage() : "The speaker didn’t answer");
            }
        });
    }

    private @Nullable Object run(String op, JSONObject m) throws Exception {
        switch (op) {
            case "scan":
                search();
                return list();
            case "add":
                // Test versions only: a (pretend) speaker at a known address, e.g. reached over USB.
                if (!BuildConfig.WEB_DEBUG) throw new Exception("Not available");
                describe(m.optString("location"));
                return list();
            case "open": {
                Device device = devices.get(m.optString("id"));
                if (device == null) throw new Exception("That speaker is no longer on the network");
                closeSession(true);
                Session s = new Session(device);
                session = s;
                try {
                    s.open();
                } catch (Exception e) {
                    if (session == s) closeSession(false);
                    throw e;
                }
                return null;
            }
            case "kind": {
                Session s = session;
                return new JSONObject().put("sonos", s != null && s.device.sonos);
            }
            case "load": {
                Session s = session;
                if (s == null) throw new Exception("Not connected to a speaker");
                Item it = new Item();
                it.token = m.optString("token");
                it.size = m.optLong("size");
                it.ext = m.optString("ext");
                it.type = typeOf(it.ext, m.optString("mime"));
                it.streamed = m.optBoolean("streamed");
                item = it;
                s.token = it.token;
                int port = startServer();
                String host = localAddressFor(s.device.host) + ":" + port + "/m/" + it.token;
                // Speakers judge a file by its name: an audiobook (.m4b) is offered as plain .m4a.
                String ext = "m4b".equals(it.ext) ? "m4a" : it.ext.matches("\\w{2,5}") ? it.ext : "mp3";
                s.load(new Source(it, host, ext), m.optString("title"), m.optString("author"), it.type, m.optDouble("time", 0), m.optDouble("duration", 0));
                return null;
            }
            case "command": {
                Session s = session;
                if (s == null) throw new Exception("Not connected to a speaker");
                String name = m.optString("name");
                double value = m.optDouble("value", 0);
                switch (name) {
                    case "play": s.play(); break;
                    case "pause": s.pause(); break;
                    case "seek": s.seek(value); break;
                    case "volume": s.setVolume(Math.min(1, Math.max(0, value))); break;
                    default: break; // these players only do normal speed
                }
                return null;
            }
            case "close":
                closeSession(true);
                return null;
            default:
                throw new Exception("Unknown request");
        }
    }

    /** Turn down a request from the page. */
    void fail(JSONObject m, String error) {
        reply(m.optInt("req"), false, null, error);
    }

    private void reply(int req, boolean ok, @Nullable Object result, @Nullable String error) {
        try {
            JSONObject r = new JSONObject().put("cast", "reply").put("req", req).put("ok", ok);
            if (result != null) r.put("result", result);
            if (error != null) r.put("error", error);
            post(r);
        } catch (JSONException e) {
            // can't happen
        }
    }

    private void post(JSONObject message) {
        main.post(() -> page.post(message));
    }

    /** The page answers an ask: {type: 'castAnswer', id, …} as text. */
    void answer(JSONObject m) {
        CompletableFuture<Object> f = asks.remove(m.optInt("id"));
        if (f == null) return;
        if (m.has("error")) f.completeExceptionally(new IOException(m.optString("error")));
        else if (m.has("b64")) f.complete(Base64.decode(m.optString("b64"), Base64.DEFAULT));
        else f.complete(m);
    }

    /** The page answers a read with raw bytes: [id: 4 bytes][data]. */
    void answer(byte[] bytes) {
        if (bytes.length < 4) return;
        int id = ((bytes[0] & 0xff) << 24) | ((bytes[1] & 0xff) << 16) | ((bytes[2] & 0xff) << 8) | (bytes[3] & 0xff);
        CompletableFuture<Object> f = asks.remove(id);
        if (f == null) return;
        byte[] data = new byte[bytes.length - 4];
        System.arraycopy(bytes, 4, data, 0, data.length);
        f.complete(data);
    }

    /** Ask the page something (from a background thread) and wait for the answer. */
    private Object ask(JSONObject question) throws IOException {
        int id = nextAsk.getAndIncrement();
        CompletableFuture<Object> f = new CompletableFuture<>();
        asks.put(id, f);
        try {
            question.put("id", id).put("binary", binary);
        } catch (JSONException e) {
            throw new IOException(e);
        }
        post(question);
        try {
            return f.get(20, TimeUnit.SECONDS);
        } catch (Exception e) {
            throw new IOException("The app didn’t hand over the book", e);
        } finally {
            asks.remove(id);
        }
    }

    private byte[] readFromPage(String token, int from, long start, long end) throws IOException {
        try {
            Object a = ask(new JSONObject().put("ask", "read").put("token", token).put("from", from).put("start", start).put("end", end));
            if (a instanceof byte[]) return (byte[]) a;
            throw new IOException("unreadable");
        } catch (JSONException e) {
            throw new IOException(e);
        }
    }

    // ---------- finding speakers ----------

    private JSONArray list() throws JSONException {
        List<Device> sorted = new ArrayList<>(devices.values());
        Collections.sort(sorted, (a, b) -> a.name.compareToIgnoreCase(b.name));
        JSONArray out = new JSONArray();
        for (Device d : sorted) {
            out.put(new JSONObject().put("id", d.id).put("name", d.name).put("kind", "upnp").put("icon", d.icon));
        }
        return out;
    }

    private void emitDevices() {
        try {
            post(new JSONObject().put("cast", "devices").put("list", list()));
        } catch (JSONException e) {
            // can't happen
        }
    }

    /** Ask the home network for UPnP players; they answer within a few seconds. */
    private void search() {
        // Forget devices that stopped answering a while ago.
        Session s = session;
        for (Map.Entry<String, Device> e : devices.entrySet()) {
            if (System.currentTimeMillis() - e.getValue().seen > 180000 && (s == null || s.device != e.getValue())) devices.remove(e.getKey());
        }
        net.execute(() -> {
            WifiManager wm = (WifiManager) context.getSystemService(Context.WIFI_SERVICE);
            WifiManager.MulticastLock lock = wm.createMulticastLock("Nextpage:search");
            lock.acquire();
            Set<String> described = Collections.synchronizedSet(new HashSet<>());
            byte[] query = ("M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: \"ssdp:discover\"\r\nMX: 2\r\nST: " + AVT + "\r\n\r\n")
                    .getBytes(StandardCharsets.US_ASCII);
            try (DatagramSocket socket = new DatagramSocket()) {
                socket.setSoTimeout(500);
                InetAddress group = InetAddress.getByName("239.255.255.250");
                long until = System.currentTimeMillis() + 4500;
                long nextSend = 0;
                int sent = 0;
                byte[] buffer = new byte[4096];
                while (System.currentTimeMillis() < until) {
                    if (sent < 2 && System.currentTimeMillis() >= nextSend) {
                        socket.send(new DatagramPacket(query, query.length, group, 1900));
                        sent++;
                        nextSend = System.currentTimeMillis() + 600;
                    }
                    DatagramPacket packet = new DatagramPacket(buffer, buffer.length);
                    try {
                        socket.receive(packet);
                    } catch (SocketTimeoutException e) {
                        continue;
                    }
                    String text = new String(packet.getData(), 0, packet.getLength(), StandardCharsets.US_ASCII);
                    Matcher loc = Pattern.compile("(?im)^location:\\s*(\\S+)").matcher(text);
                    if (loc.find() && described.add(loc.group(1))) {
                        String location = loc.group(1);
                        net.execute(() -> {
                            try {
                                describe(location);
                            } catch (Exception e) {
                                // not a player we can use
                            }
                        });
                    }
                }
            } catch (IOException e) {
                // no network (or no permission): nothing found
            } finally {
                lock.release();
            }
        });
    }

    private void describe(String location) throws IOException {
        String text = http("GET", location, null, null).body;
        if (!text.contains(AVT)) return;
        String avtUrl = control(text, location, AVT);
        if (avtUrl == null) return;
        String maker = tag(text, "manufacturer");
        String name = tag(text, "roomName");
        if (name == null) name = tag(text, "friendlyName");
        if (name == null) name = "Speaker";
        String about = name + " " + tag(text, "modelName") + " " + tag(text, "modelDescription");
        Device d = new Device();
        String udn = tag(text, "UDN");
        d.id = "upnp:" + (udn != null ? udn : location);
        d.name = name;
        d.icon = Pattern.compile("tv|television", Pattern.CASE_INSENSITIVE).matcher(about).find() ? "tv" : "speaker";
        d.sonos = maker != null && maker.toLowerCase(Locale.ROOT).contains("sonos");
        d.host = new URL(location).getHost();
        d.avtUrl = avtUrl;
        d.rcUrl = control(text, location, RC);
        d.seen = System.currentTimeMillis();
        devices.put(d.id, d);
        emitDevices();
    }

    private static @Nullable String control(String description, String location, String type) throws IOException {
        Matcher m = Pattern.compile("<service>([\\s\\S]*?)</service>").matcher(description);
        while (m.find()) {
            if (m.group(1).contains(type)) {
                String url = tag(m.group(1), "controlURL");
                if (url != null) return new URL(new URL(location), url).toString();
            }
        }
        return null;
    }

    // ---------- talking to a speaker ----------

    private static final class Response {
        int status;
        String body;
    }

    private static Response http(String method, String url, @Nullable Map<String, String> headers, @Nullable String body) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(6000);
        c.setReadTimeout(6000);
        c.setRequestMethod(method);
        // A fresh connection each time: speakers close idle ones, and reusing one of
        // those fails with "unexpected end of stream".
        c.setRequestProperty("Connection", "close");
        if (headers != null) for (Map.Entry<String, String> h : headers.entrySet()) c.setRequestProperty(h.getKey(), h.getValue());
        if (body != null) {
            byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
            c.setDoOutput(true);
            c.setFixedLengthStreamingMode(bytes.length);
            try (OutputStream out = c.getOutputStream()) {
                out.write(bytes);
            }
        }
        Response r = new Response();
        r.status = c.getResponseCode();
        InputStream in = r.status >= 400 ? c.getErrorStream() : c.getInputStream();
        r.body = in == null ? "" : readAll(in);
        c.disconnect();
        return r;
    }

    private static String readAll(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        for (int n; (n = in.read(buffer)) > 0; ) out.write(buffer, 0, n);
        in.close();
        return out.toString("UTF-8");
    }

    static @Nullable String tag(String xml, String name) {
        Matcher m = Pattern.compile("<(?:\\w+:)?" + name + "[^>]*>([\\s\\S]*?)</(?:\\w+:)?" + name + ">").matcher(xml);
        return m.find() ? unescape(m.group(1).trim()) : null;
    }

    private static String unescape(String s) {
        return s.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&apos;", "'").replace("&amp;", "&");
    }

    private static String escape(String s) {
        StringBuilder out = new StringBuilder();
        for (char ch : s.toCharArray()) {
            if (ch == '<' || ch == '>' || ch == '&' || ch == '"' || ch == '\'') out.append("&#").append((int) ch).append(';');
            else out.append(ch);
        }
        return out.toString();
    }

    private static String hms(double seconds) {
        long s = Math.max(0, (long) Math.floor(seconds));
        return String.format(Locale.ROOT, "%d:%02d:%02d", s / 3600, (s % 3600) / 60, s % 60);
    }

    private static double fromHms(@Nullable String text) {
        if (text == null) return 0;
        String[] parts = text.split(":");
        if (parts.length != 3) return 0;
        try {
            return Integer.parseInt(parts[0]) * 3600 + Integer.parseInt(parts[1]) * 60 + Double.parseDouble(parts[2]);
        } catch (NumberFormatException e) {
            return 0;
        }
    }

    private static String typeOf(String ext, String given) {
        switch (ext) {
            case "mp3": return "audio/mpeg";
            case "m4b": case "m4a": return "audio/mp4";
            case "aac": return "audio/aac";
            case "flac": return "audio/flac";
            case "wav": return "audio/wav";
            case "ogg": case "oga": case "opus": return "audio/ogg";
            default: return given.isEmpty() ? "audio/mpeg" : given;
        }
    }

    /** Where the speaker fetches the book: the file as it is, or a stream starting at a moment. */
    private final class Source {
        final Item item;
        final String host, ext;

        Source(Item item, String host, String ext) {
            this.item = item;
            this.host = host;
            this.ext = ext;
        }

        /** {url, base}: base is the time the address starts at. */
        Object[] from(double time) throws IOException {
            if (!item.streamed) return new Object[] {"http://" + host + "/audio." + ext, 0.0};
            try {
                JSONObject at = (JSONObject) ask(new JSONObject().put("ask", "cue").put("token", item.token).put("time", time));
                return new Object[] {"aac://" + host + "/" + at.getInt("index") + "/audio.aac", at.getDouble("base")};
            } catch (JSONException | ClassCastException e) {
                throw new IOException("The app couldn’t prepare the book for the speaker", e);
            }
        }
    }

    /** One UPnP speaker, as in cast.cjs: one command at a time, its state asked for every second. */
    private final class Session {
        final Device device;
        final ScheduledExecutorService queue = Executors.newSingleThreadScheduledExecutor();
        @Nullable ScheduledFuture<?> timer;
        @Nullable Source source;
        String title = "", author = "", type = "audio/mpeg";
        volatile String token = "";
        String url = "";
        double base, duration, lastTime;
        @Nullable Double pendingSeek;
        boolean recue, wanted, wasPlaying;
        int polls, failures, pauses;
        double volume = -1;

        Session(Device device) {
            this.device = device;
        }

        /** Run on the session's own thread, and wait for it. */
        private <T> T run(java.util.concurrent.Callable<T> task) throws Exception {
            try {
                return queue.submit(task).get(60, TimeUnit.SECONDS);
            } catch (java.util.concurrent.ExecutionException e) {
                Throwable cause = e.getCause();
                throw cause instanceof Exception ? (Exception) cause : e;
            }
        }

        String soap(String service, String action, String... args) throws IOException {
            boolean rc = "rc".equals(service);
            String type = rc ? RC : AVT;
            String controlUrl = rc ? device.rcUrl : device.avtUrl;
            if (controlUrl == null) throw new IOException("The speaker can’t do that");
            StringBuilder fields = new StringBuilder("<InstanceID>0</InstanceID>");
            for (int i = 0; i + 1 < args.length; i += 2) fields.append('<').append(args[i]).append('>').append(escape(args[i + 1])).append("</").append(args[i]).append('>');
            String body = "<?xml version=\"1.0\" encoding=\"utf-8\"?>"
                    + "<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\" s:encodingStyle=\"http://schemas.xmlsoap.org/soap/encoding/\">"
                    + "<s:Body><u:" + action + " xmlns:u=\"" + type + "\">" + fields + "</u:" + action + "></s:Body></s:Envelope>";
            Map<String, String> headers = new java.util.HashMap<>();
            headers.put("Content-Type", "text/xml; charset=\"utf-8\"");
            headers.put("SOAPACTION", "\"" + type + "#" + action + "\"");
            Response r = http("POST", controlUrl, headers, body);
            if (!action.startsWith("Get")) Log.i(TAG, action + " → " + r.status);
            if (r.status != 200) {
                String code = tag(r.body, "errorCode");
                throw new IOException("The speaker refused (" + action + (code != null ? ", error " + code : "") + ")");
            }
            return r.body;
        }

        void open() throws Exception {
            run(() -> soap("avt", "GetTransportInfo")); // is it there and listening?
            timer = queue.scheduleWithFixedDelay(this::poll, POLL_MS, POLL_MS, TimeUnit.MILLISECONDS);
        }

        void load(Source source, String title, String author, String type, double time, double duration) throws Exception {
            run(() -> {
                this.source = source;
                this.title = title;
                this.author = author;
                this.type = type;
                this.duration = duration;
                wanted = false;
                cue(time);
                return null;
            });
        }

        /** Point the speaker at the file, ready to play from this time. */
        void cue(double time) throws IOException {
            url = "";
            Object[] at = source.from(time);
            String address = (String) at[0];
            // Sonos works out the details itself; other players want a description of the file.
            String meta = device.sonos ? "" :
                    "<DIDL-Lite xmlns=\"urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\" xmlns:upnp=\"urn:schemas-upnp-org:metadata-1-0/upnp/\">"
                            + "<item id=\"0\" parentID=\"-1\" restricted=\"1\"><dc:title>" + escape(title) + "</dc:title><dc:creator>" + escape(author) + "</dc:creator>"
                            + "<upnp:class>object.item.audioItem.audioBook</upnp:class><res protocolInfo=\"http-get:*:" + escape(type) + ":*\">" + escape(address) + "</res></item></DIDL-Lite>";
            soap("avt", "SetAVTransportURI", "CurrentURI", address, "CurrentURIMetaData", meta);
            url = address;
            base = (Double) at[1];
            recue = false;
            wasPlaying = false;
            lastTime = time;
            pendingSeek = null;
            if (!source.item.streamed && time > 0) {
                // Some players only take a position once they are playing.
                try {
                    soap("avt", "Seek", "Unit", "REL_TIME", "Target", hms(time));
                } catch (IOException e) {
                    pendingSeek = time;
                }
            }
        }

        void play() throws Exception {
            run(() -> {
                // A stream can't be picked up where it was paused: start a new one from that moment.
                if (recue) cue(lastTime);
                soap("avt", "Play", "Speed", "1");
                wanted = true;
                for (int i = 0; pendingSeek != null && i < 6; i++) {
                    Thread.sleep(500);
                    try {
                        soap("avt", "Seek", "Unit", "REL_TIME", "Target", hms(pendingSeek));
                        pendingSeek = null;
                    } catch (IOException e) {
                        // not ready yet
                    }
                }
                hold(true);
                return null;
            });
        }

        void pause() throws Exception {
            run(() -> {
                wanted = false;
                poll(); // the exact moment, to continue from
                if (source != null && source.item.streamed) recue = true;
                try {
                    soap("avt", "Pause");
                } catch (IOException e) {
                    soap("avt", "Stop");
                }
                wasPlaying = false;
                status("paused", lastTime);
                // Stay awake and on the Wi-Fi for a while, so the speaker's own play
                // button can carry on (it needs this phone to serve the book).
                int mine = ++pauses;
                queue.schedule(() -> {
                    if (!wanted && pauses == mine && session == this) hold(false);
                }, PAUSE_HOLD_MINUTES, TimeUnit.MINUTES);
                return null;
            });
        }

        void seek(double time) throws Exception {
            run(() -> {
                if (source == null) return null;
                if (!source.item.streamed) {
                    soap("avt", "Seek", "Unit", "REL_TIME", "Target", hms(time));
                    return null;
                }
                // The stream starts wherever it is asked to: a jump is a new stream.
                boolean resume = wanted;
                cue(time);
                if (resume) soap("avt", "Play", "Speed", "1");
                return null;
            });
        }

        void setVolume(double level) throws Exception {
            volume = level;
            run(() -> soap("rc", "SetVolume", "Channel", "Master", "DesiredVolume", String.valueOf(Math.round(level * 100))));
        }

        /** Ask the speaker how it's doing and tell the page. Runs on the session's thread. */
        void poll() {
            if (url.isEmpty()) return;
            boolean resumed = recue && resumedOnSpeaker();
            if (recue && !resumed) return;
            String asked = url;
            try {
                String transport = tag(soap("avt", "GetTransportInfo"), "CurrentTransportState");
                String info = soap("avt", "GetPositionInfo");
                String playingUrl = tag(info, "TrackURI");
                // Something else (the Sonos app, Spotify) started playing on the speaker.
                if (playingUrl != null && playingUrl.matches("^(https?:|x-).*") && !playingUrl.contains(token)) {
                    status("closed", lastTime);
                    main.post(() -> {
                        if (session == this) closeSession(false);
                    });
                    return;
                }
                if (polls++ % 3 == 0 && device.rcUrl != null) {
                    try {
                        volume = Double.parseDouble(tag(soap("rc", "GetVolume", "Channel", "Master"), "CurrentVolume")) / 100;
                    } catch (Exception e) {
                        // keep the last known volume
                    }
                }
                if (!url.equals(asked)) return; // pointed somewhere else meanwhile
                double time = base + fromHms(tag(info, "RelTime"));
                if (resumed && Math.abs(time - lastTime) > 5) {
                    // The speaker started the stream over (it had let go of it during the
                    // pause): a new one from the moment the book was paused.
                    double at = lastTime;
                    cue(at);
                    soap("avt", "Play", "Speed", "1");
                    wasPlaying = true;
                    status("playing", at);
                    failures = 0;
                    return;
                }
                String state = "PLAYING".equals(transport) ? "playing" : "TRANSITIONING".equals(transport) ? "buffering" : "paused";
                if ("STOPPED".equals(transport) && wasPlaying && duration > 0 && lastTime >= duration - 5) state = "ended";
                if ("STOPPED".equals(transport) || recue) time = lastTime; // stopping resets the speaker's clock
                wasPlaying = "PLAYING".equals(transport) || ("TRANSITIONING".equals(transport) && wasPlaying);
                lastTime = time;
                status(state, time);
                failures = 0;
            } catch (Exception e) {
                if (++failures >= 5) {
                    status("closed", lastTime);
                    main.post(() -> {
                        if (session == this) closeSession(false);
                    });
                }
            }
        }

        /**
         * Paused on a stream, the speaker is only asked now and then whether its own
         * play button (or its app) started it again. If so the book carries on; the
         * normal check after this notices if it's something else playing instead.
         */
        private boolean resumedOnSpeaker() {
            if (polls++ % 3 != 0) return false;
            try {
                if (!"PLAYING".equals(tag(soap("avt", "GetTransportInfo"), "CurrentTransportState"))) return false;
            } catch (Exception e) {
                return false; // out of reach for now; the session stays
            }
            recue = false;
            wanted = true;
            wasPlaying = true;
            hold(true);
            return true;
        }

        void status(String state, double time) {
            if (session != this) return;
            try {
                JSONObject s = new JSONObject().put("state", state).put("time", time).put("rate", 1);
                if (volume >= 0) s.put("volume", volume);
                post(new JSONObject().put("cast", "status").put("status", s));
            } catch (JSONException e) {
                // can't happen
            }
        }

        void close(boolean stop) {
            if (timer != null) timer.cancel(false);
            queue.execute(() -> {
                if (stop && !url.isEmpty()) {
                    try {
                        soap("avt", "Stop");
                    } catch (IOException e) {
                        // already gone
                    }
                }
                url = "";
            });
            queue.shutdown();
        }
    }

    private void closeSession(boolean stop) {
        Session old = session;
        session = null;
        item = null;
        if (old != null) old.close(stop);
        hold(false);
    }

    /** Keep the phone's processor and Wi-Fi awake while a speaker plays from it (screen off too): it serves the book. */
    @SuppressWarnings("deprecation")
    private synchronized void hold(boolean on) {
        if (on && session != null) {
            if (wake == null) {
                wake = ((PowerManager) context.getSystemService(Context.POWER_SERVICE)).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Nextpage:speaker");
                wake.setReferenceCounted(false);
            }
            if (wifi == null) {
                wifi = ((WifiManager) context.getSystemService(Context.WIFI_SERVICE)).createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "Nextpage:speaker");
                wifi.setReferenceCounted(false);
            }
            wake.acquire(6 * 60 * 60 * 1000L);
            wifi.acquire();
        } else if (!on) {
            if (wake != null && wake.isHeld()) wake.release();
            if (wifi != null && wifi.isHeld()) wifi.release();
        }
    }

    /** The app is closing. */
    void stop() {
        closeSession(true);
        try {
            if (server != null) server.close();
        } catch (IOException e) {
            // already closed
        }
        net.shutdownNow();
    }

    // ---------- the book, served to the speaker ----------

    private synchronized int startServer() throws IOException {
        if (server != null && !server.isClosed()) return server.getLocalPort();
        ServerSocket s = new ServerSocket();
        s.setReuseAddress(true);
        s.bind(new InetSocketAddress(0));
        server = s;
        net.execute(() -> {
            while (!s.isClosed()) {
                try {
                    Socket client = s.accept();
                    net.execute(() -> serve(client));
                } catch (IOException e) {
                    return;
                }
            }
        });
        return s.getLocalPort();
    }

    private static final Pattern REQUEST = Pattern.compile("^(GET|HEAD) /m/([\\w-]+)/(?:(\\d+)/)?\\S* HTTP");

    private void serve(Socket client) {
        try (Socket c = client) {
            c.setSoTimeout(30000);
            BufferedReader in = new BufferedReader(new InputStreamReader(c.getInputStream(), StandardCharsets.ISO_8859_1));
            String line = in.readLine();
            if (line == null) return;
            Log.i(TAG, "speaker asks: " + line);
            String range = null;
            for (String h; (h = in.readLine()) != null && !h.isEmpty(); ) {
                if (h.regionMatches(true, 0, "range:", 0, 6)) range = h.substring(6).trim();
            }
            OutputStream out = c.getOutputStream();
            Matcher m = REQUEST.matcher(line);
            Item it = item;
            if (!m.find() || it == null || !it.token.equals(m.group(2)) || (m.group(3) != null && !it.streamed)) {
                out.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".getBytes(StandardCharsets.US_ASCII));
                return;
            }
            boolean head = "HEAD".equals(m.group(1));
            int from = m.group(3) != null ? Integer.parseInt(m.group(3)) : -1;
            long size = from >= 0 ? streamSize(it, from) : it.size;
            String type = from >= 0 ? "audio/aac" : it.type;
            long start = 0;
            long end = size - 1;
            Matcher r = range != null ? Pattern.compile("^bytes=(\\d*)-(\\d*)$").matcher(range) : null;
            boolean ranged = r != null && r.find() && (!r.group(1).isEmpty() || !r.group(2).isEmpty());
            if (ranged) {
                if (!r.group(1).isEmpty()) {
                    start = Long.parseLong(r.group(1));
                    if (!r.group(2).isEmpty()) end = Math.min(end, Long.parseLong(r.group(2)));
                } else start = Math.max(0, size - Long.parseLong(r.group(2)));
                if (start > end || start >= size) {
                    out.write(("HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */" + size + "\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
                    return;
                }
            }
            String headers = "HTTP/1.1 " + (ranged ? "206 Partial Content" : "200 OK") + "\r\n"
                    + "Content-Type: " + type + "\r\n"
                    + "Content-Length: " + (end - start + 1) + "\r\n"
                    + "Accept-Ranges: bytes\r\n"
                    + (ranged ? "Content-Range: bytes " + start + "-" + end + "/" + size + "\r\n" : "")
                    + "transferMode.dlna.org: Streaming\r\n"
                    + "Connection: close\r\n\r\n";
            out.write(headers.getBytes(StandardCharsets.US_ASCII));
            if (head) return;
            for (long pos = start; pos <= end; ) {
                byte[] chunk = readFromPage(it.token, from, pos, Math.min(pos + CHUNK, end + 1));
                if (chunk.length == 0) break;
                out.write(chunk);
                pos += chunk.length;
            }
            out.flush();
        } catch (IOException | RuntimeException e) {
            // the speaker hung up, or the page couldn't read the book
        }
    }

    private long streamSize(Item it, int from) throws IOException {
        try {
            JSONObject a = (JSONObject) ask(new JSONObject().put("ask", "size").put("token", it.token).put("from", from));
            return a.getLong("size");
        } catch (JSONException | ClassCastException e) {
            throw new IOException(e);
        }
    }

    /** This phone's address on the network the speaker is on. */
    private static String localAddressFor(String host) {
        try (DatagramSocket s = new DatagramSocket()) {
            s.connect(InetAddress.getByName(host), 9);
            InetAddress a = s.getLocalAddress();
            if (a instanceof Inet4Address && !a.isAnyLocalAddress()) return a.getHostAddress();
        } catch (IOException e) {
            // fall back below
        }
        try {
            for (NetworkInterface i : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (i.isLoopback() || !i.isUp()) continue;
                for (InetAddress a : Collections.list(i.getInetAddresses())) if (a instanceof Inet4Address) return a.getHostAddress();
            }
        } catch (IOException e) {
            // nothing better
        }
        return "127.0.0.1";
    }
}
