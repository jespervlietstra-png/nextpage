package app.nextpage;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.media.AudioManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Process;
import android.support.v4.media.MediaBrowserCompat;
import android.support.v4.media.MediaDescriptionCompat;
import android.support.v4.media.MediaMetadataCompat;
import android.support.v4.media.session.MediaSessionCompat;
import android.support.v4.media.session.PlaybackStateCompat;
import android.view.KeyEvent;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;
import androidx.media.MediaBrowserServiceCompat;

import java.util.ArrayList;
import java.util.List;
import java.util.Objects;

/**
 * The phone's media controls for the book playing in the app's page: the lock
 * screen, the notification, and headphone, watch and car buttons. The sound itself
 * comes from the page (MainActivity's WebView); this shows what the page reports
 * and passes the buttons back to it.
 *
 * From the first play it stays in the foreground until the app is closed, also
 * while paused, so Android doesn't put the app to sleep and the controls keep
 * working however long the pause.
 */
public class PlaybackService extends MediaBrowserServiceCompat {
    private static final String CHANNEL = "playback";
    private static final int NOTIFICATION_ID = 1;
    private static final String ACTION_PREFIX = "app.nextpage.";
    private static final long ACTIONS = PlaybackStateCompat.ACTION_PLAY
            | PlaybackStateCompat.ACTION_PAUSE
            | PlaybackStateCompat.ACTION_PLAY_PAUSE
            | PlaybackStateCompat.ACTION_STOP
            | PlaybackStateCompat.ACTION_SEEK_TO
            | PlaybackStateCompat.ACTION_FAST_FORWARD
            | PlaybackStateCompat.ACTION_REWIND
            | PlaybackStateCompat.ACTION_PLAY_FROM_MEDIA_ID;

    /** What the page last reported. Only touched on the main thread. */
    static final class NowPlaying {
        String id = "";
        String title = "";
        String author = "";
        String chapter = "";
        boolean playing;
        double position;
        double duration;
        double rate = 1;
        /** SystemClock.elapsedRealtime() when the position was measured. */
        long at;
        @Nullable Bitmap art;
        String artFor = "";
    }

    static @Nullable NowPlaying now;
    /** The running service, if any. Only touched on the main thread. */
    private static @Nullable PlaybackService running;

    private MediaSessionCompat session;
    private boolean foreground;
    private boolean noisyRegistered;
    private String metadataKey = "";

    /** Headphones unplugged or disconnected: pause rather than play out loud. */
    private final BroadcastReceiver noisy = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction())) MainActivity.send("pause", 0);
        }
    };

    /** Show the latest state, starting the service at the first play. Main thread. */
    static void update(Context context) {
        if (running != null) {
            running.refresh();
        } else if (now != null && now.playing) {
            try {
                ContextCompat.startForegroundService(context, new Intent(context, PlaybackService.class));
            } catch (RuntimeException e) {
                // Not allowed from the background (Android 12+); the next play from the app starts it.
            }
        }
    }

    /** The app is being closed: take the controls away. Main thread. */
    static void shutDown() {
        now = null;
        if (running != null) running.stop();
    }

    @Override
    public void onCreate() {
        super.onCreate();
        running = this;
        NotificationManager manager = getSystemService(NotificationManager.class);
        NotificationChannel channel = new NotificationChannel(CHANNEL, getString(R.string.channel_name), NotificationManager.IMPORTANCE_LOW);
        channel.setShowBadge(false);
        manager.createNotificationChannel(channel);

        session = new MediaSessionCompat(this, "Nextpage");
        session.setCallback(new MediaSessionCompat.Callback() {
            @Override
            public void onPlay() {
                MainActivity.send("play", 0);
            }

            @Override
            public void onPlayFromMediaId(String mediaId, Bundle extras) {
                MainActivity.send("play", 0);
            }

            @Override
            public void onPause() {
                MainActivity.send("pause", 0);
            }

            @Override
            public void onStop() {
                MainActivity.send("pause", 0);
            }

            @Override
            public void onSeekTo(long ms) {
                MainActivity.send("seek", ms / 1000.0);
            }

            @Override
            public void onFastForward() {
                MainActivity.send("skip", 30);
            }

            @Override
            public void onRewind() {
                MainActivity.send("skip", -15);
            }

            @Override
            public void onCustomAction(String action, Bundle extras) {
                if ("rewind".equals(action)) onRewind();
                else if ("forward".equals(action)) onFastForward();
            }

            /**
             * Next and previous (a double or triple tap on many earbuds) jump 30 seconds
             * forward or 15 back. Handled here so the lock screen can show those two
             * jumps instead of "next track" and "previous track" buttons.
             */
            @Override
            public boolean onMediaButtonEvent(Intent intent) {
                KeyEvent key = intent.getParcelableExtra(Intent.EXTRA_KEY_EVENT);
                if (key != null && (key.getKeyCode() == KeyEvent.KEYCODE_MEDIA_NEXT || key.getKeyCode() == KeyEvent.KEYCODE_MEDIA_PREVIOUS)) {
                    if (key.getAction() == KeyEvent.ACTION_DOWN && key.getRepeatCount() == 0) {
                        if (key.getKeyCode() == KeyEvent.KEYCODE_MEDIA_NEXT) onFastForward();
                        else onRewind();
                    }
                    return true;
                }
                return super.onMediaButtonEvent(intent);
            }
        });
        Intent open = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        session.setSessionActivity(PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT));
        setSessionToken(session.getSessionToken());
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;
        if (action != null && action.startsWith(ACTION_PREFIX)) {
            switch (action.substring(ACTION_PREFIX.length())) {
                case "play": MainActivity.send("play", 0); break;
                case "pause": MainActivity.send("pause", 0); break;
                case "rewind": MainActivity.send("skip", -15); break;
                case "forward": MainActivity.send("skip", 30); break;
            }
        }
        if (now != null) {
            refresh();
        } else if (!foreground) {
            // Started for the foreground, but the app has nothing to show (any more).
            startInForeground(new NotificationCompat.Builder(this, CHANNEL)
                    .setSmallIcon(R.drawable.ic_notification)
                    .setContentTitle(getString(R.string.app_name))
                    .setSilent(true)
                    .build());
            stop();
        }
        return START_NOT_STICKY;
    }

    private void refresh() {
        NowPlaying n = now;
        if (n == null) return;
        String key = n.id + '\n' + n.title + '\n' + n.author + '\n' + Math.round(n.duration) + '\n' + n.artFor;
        if (!key.equals(metadataKey)) {
            metadataKey = key;
            session.setMetadata(new MediaMetadataCompat.Builder()
                    .putString(MediaMetadataCompat.METADATA_KEY_MEDIA_ID, n.id)
                    .putString(MediaMetadataCompat.METADATA_KEY_TITLE, n.title)
                    .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, n.author)
                    .putLong(MediaMetadataCompat.METADATA_KEY_DURATION, Math.round(n.duration * 1000))
                    .putBitmap(MediaMetadataCompat.METADATA_KEY_ART, n.art)
                    .build());
        }
        session.setPlaybackState(new PlaybackStateCompat.Builder()
                .setActions(ACTIONS)
                .addCustomAction(new PlaybackStateCompat.CustomAction.Builder("rewind", getString(R.string.rewind), R.drawable.ic_rewind).build())
                .addCustomAction(new PlaybackStateCompat.CustomAction.Builder("forward", getString(R.string.forward), R.drawable.ic_forward).build())
                .setState(n.playing ? PlaybackStateCompat.STATE_PLAYING : PlaybackStateCompat.STATE_PAUSED,
                        Math.round(n.position * 1000), (float) n.rate, n.at)
                .build());
        session.setActive(true);

        Notification notification = buildNotification(n);
        if (!foreground) startInForeground(notification);
        else getSystemService(NotificationManager.class).notify(NOTIFICATION_ID, notification);

        if (n.playing && !noisyRegistered) {
            ContextCompat.registerReceiver(this, noisy, new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY), ContextCompat.RECEIVER_NOT_EXPORTED);
            noisyRegistered = true;
        } else if (!n.playing && noisyRegistered) {
            unregisterReceiver(noisy);
            noisyRegistered = false;
        }
    }

    private void startInForeground(Notification notification) {
        try {
            ServiceCompat.startForeground(this, NOTIFICATION_ID, notification,
                    Build.VERSION.SDK_INT >= 29 ? ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK : 0);
            foreground = true;
        } catch (RuntimeException e) {
            // Not allowed right now (started in the background); the controls still work without it.
        }
    }

    private Notification buildNotification(NowPlaying n) {
        return new NotificationCompat.Builder(this, CHANNEL)
                .setSmallIcon(R.drawable.ic_notification)
                .setContentTitle(n.title)
                .setContentText(n.chapter.isEmpty() ? n.author : n.chapter)
                .setLargeIcon(n.art)
                .setContentIntent(session.getController().getSessionActivity())
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setShowWhen(false)
                .setSilent(true)
                .setOngoing(true)
                .addAction(R.drawable.ic_rewind, getString(R.string.rewind), button("rewind"))
                .addAction(n.playing ? R.drawable.ic_pause : R.drawable.ic_play,
                        getString(n.playing ? R.string.pause : R.string.play), button(n.playing ? "pause" : "play"))
                .addAction(R.drawable.ic_forward, getString(R.string.forward), button("forward"))
                .setStyle(new androidx.media.app.NotificationCompat.MediaStyle()
                        .setMediaSession(session.getSessionToken())
                        .setShowActionsInCompactView(0, 1, 2))
                .build();
    }

    private PendingIntent button(String name) {
        Intent intent = new Intent(this, PlaybackService.class).setAction(ACTION_PREFIX + name);
        return PendingIntent.getService(this, name.hashCode(), intent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private void stop() {
        if (noisyRegistered) {
            unregisterReceiver(noisy);
            noisyRegistered = false;
        }
        session.setActive(false);
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
        foreground = false;
        stopSelf();
    }

    /** Swiped away from the recent apps: the app is closed, so the book stops too. */
    @Override
    public void onTaskRemoved(Intent rootIntent) {
        MainActivity.send("pause", 0);
        shutDown();
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        if (running == this) running = null;
        if (noisyRegistered) unregisterReceiver(noisy);
        session.release();
        super.onDestroy();
    }

    /**
     * The phone's media controls connect here to offer "resume" for the last book.
     * Only the phone itself and this app may look; the book's title is nobody else's business.
     */
    @Nullable
    @Override
    public BrowserRoot onGetRoot(@NonNull String clientPackageName, int clientUid, @Nullable Bundle rootHints) {
        boolean trusted = clientUid == Process.myUid() || clientUid == Process.SYSTEM_UID
                || "com.android.systemui".equals(clientPackageName);
        if (!trusted || now == null) return null;
        if (rootHints != null && rootHints.getBoolean(BrowserRoot.EXTRA_RECENT)) {
            Bundle extras = new Bundle();
            extras.putBoolean(BrowserRoot.EXTRA_RECENT, true);
            return new BrowserRoot("recent", extras);
        }
        return new BrowserRoot("root", null);
    }

    @Override
    public void onLoadChildren(@NonNull String parentId, @NonNull Result<List<MediaBrowserCompat.MediaItem>> result) {
        List<MediaBrowserCompat.MediaItem> items = new ArrayList<>();
        NowPlaying n = now;
        if (n != null) {
            MediaDescriptionCompat description = new MediaDescriptionCompat.Builder()
                    .setMediaId(n.id)
                    .setTitle(n.title)
                    .setSubtitle(n.author)
                    .setIconBitmap(Objects.equals(n.artFor, n.id) ? n.art : null)
                    .build();
            items.add(new MediaBrowserCompat.MediaItem(description, MediaBrowserCompat.MediaItem.FLAG_PLAYABLE));
        }
        result.sendResult(items);
    }
}
