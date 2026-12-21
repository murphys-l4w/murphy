package com.murphy.sharedroom;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.Binder;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;

import org.json.JSONObject;

import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Keeps the room playing and controllable while the app is in the background:
 * a foreground service with a media session (lock screen / notification / car),
 * a wake lock so playback survives screen-off, and audio-focus handling.
 * The actual audio still comes from the WebView; this service mirrors its state.
 */
public class PlaybackService extends Service {
    public interface CommandSink {
        void onCommand(String command);
    }

    public class LocalBinder extends Binder {
        public PlaybackService get() {
            return PlaybackService.this;
        }
    }

    private static final String CHANNEL_ID = "playback";
    private static final String ACTION_PLAY = "com.murphy.sharedroom.PLAY";
    private static final String ACTION_PAUSE = "com.murphy.sharedroom.PAUSE";
    private static final String ACTION_NEXT = "com.murphy.sharedroom.NEXT";
    private static final String ACTION_PREV = "com.murphy.sharedroom.PREV";
    private static final int NOTIFICATION_ID = 1;

    private final IBinder binder = new LocalBinder();
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService artworkLoader = Executors.newSingleThreadExecutor();

    private MediaSession session;
    private CommandSink sink;
    private PowerManager.WakeLock wakeLock;
    private AudioManager audio;
    private AudioFocusRequest focusRequest;
    private boolean hasFocus;

    private String title = "";
    private String artist = "";
    private String album = "";
    private String artworkUrl = "";
    private Bitmap artwork;
    private boolean playing;
    private long positionMs;
    private boolean foreground;

    private final AudioManager.OnAudioFocusChangeListener focusListener = change -> {
        if (change == AudioManager.AUDIOFOCUS_LOSS || change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
            command("pause");
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        createChannel();

        session = new MediaSession(this, "Murphy");
        session.setCallback(new MediaSession.Callback() {
            @Override
            public void onPlay() {
                command("play");
            }

            @Override
            public void onPause() {
                command("pause");
            }

            @Override
            public void onSkipToNext() {
                command("next");
            }

            @Override
            public void onSkipToPrevious() {
                command("prev");
            }

            @Override
            public void onSeekTo(long pos) {
                command("seek:" + (pos / 1000.0));
            }
        });
        session.setFlags(MediaSession.FLAG_HANDLES_MEDIA_BUTTONS
                | MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS);
        session.setActive(true);

        PowerManager power = (PowerManager) getSystemService(POWER_SERVICE);
        wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Murphy:playback");
        wakeLock.setReferenceCounted(false);
        audio = (AudioManager) getSystemService(AUDIO_SERVICE);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;
        if (ACTION_PLAY.equals(action)) {
            command("play");
        } else if (ACTION_PAUSE.equals(action)) {
            command("pause");
        } else if (ACTION_NEXT.equals(action)) {
            command("next");
        } else if (ACTION_PREV.equals(action)) {
            command("prev");
        }
        pushToForeground();
        return START_NOT_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return binder;
    }

    public void setCommandSink(CommandSink sink) {
        this.sink = sink;
    }

    /** Mirrors the WebView player state; called on the main thread. */
    public void update(JSONObject state) {
        title = state.optString("title", "");
        artist = state.optString("artist", "");
        album = state.optString("album", "");
        playing = state.optBoolean("playing", false);
        positionMs = Math.round(state.optDouble("pos", 0) * 1000);
        String cover = state.optString("cover", "");
        if (!cover.equals(artworkUrl)) {
            loadArtwork(cover);
        }
        publishState();
        if (playing) {
            acquireWakeLock();
            requestFocus();
        } else {
            releaseWakeLock();
            abandonFocus();
        }
        refreshNotification();
    }

    private void command(String cmd) {
        if (sink != null) {
            sink.onCommand(cmd);
        }
    }

    private void publishState() {
        long actions = PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE
                | PlaybackState.ACTION_PLAY_PAUSE | PlaybackState.ACTION_SKIP_TO_NEXT
                | PlaybackState.ACTION_SKIP_TO_PREVIOUS | PlaybackState.ACTION_SEEK_TO
                | PlaybackState.ACTION_STOP;
        session.setPlaybackState(new PlaybackState.Builder()
                .setActions(actions)
                .setState(playing ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED,
                        positionMs, playing ? 1f : 0f)
                .build());

        MediaMetadata.Builder meta = new MediaMetadata.Builder()
                .putString(MediaMetadata.METADATA_KEY_TITLE, title)
                .putString(MediaMetadata.METADATA_KEY_ARTIST, artist)
                .putString(MediaMetadata.METADATA_KEY_ALBUM, album);
        if (artwork != null) {
            meta.putBitmap(MediaMetadata.METADATA_KEY_ART, artwork);
        }
        session.setMetadata(meta.build());
    }

    private void pushToForeground() {
        try {
            startForeground(NOTIFICATION_ID, buildNotification());
            foreground = true;
        } catch (Exception ignored) {
            // Background start restrictions - keep running as a plain service.
        }
    }

    private void refreshNotification() {
        if (!foreground) {
            return;
        }
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        nm.notify(NOTIFICATION_ID, buildNotification());
    }

    private Notification buildNotification() {
        Notification.Builder builder = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);
        builder.setSmallIcon(R.drawable.ic_stat_play)
                .setContentTitle(title.isEmpty() ? "Murphy" : title)
                .setContentText(artist)
                .setLargeIcon(artwork)
                .setContentIntent(openAppIntent())
                .setOngoing(playing)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .addAction(android.R.drawable.ic_media_previous, "Previous", actionIntent(ACTION_PREV))
                .addAction(playing ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play,
                        playing ? "Pause" : "Play", actionIntent(playing ? ACTION_PAUSE : ACTION_PLAY))
                .addAction(android.R.drawable.ic_media_next, "Next", actionIntent(ACTION_NEXT));
        builder.setStyle(new Notification.MediaStyle()
                .setMediaSession(session.getSessionToken())
                .setShowActionsInCompactView(0, 1, 2));
        return builder.build();
    }

    private PendingIntent openAppIntent() {
        Intent intent = new Intent(this, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return PendingIntent.getActivity(this, 0, intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private PendingIntent actionIntent(String action) {
        Intent intent = new Intent(this, PlaybackService.class).setAction(action);
        return PendingIntent.getService(this, action.hashCode(), intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT < 26) {
            return;
        }
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID, "Playback", NotificationManager.IMPORTANCE_LOW);
        channel.setShowBadge(false);
        channel.setSound(null, null);
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        nm.createNotificationChannel(channel);
    }

    private void loadArtwork(String url) {
        artworkUrl = url;
        artwork = null;
        if (!url.startsWith("http")) {
            return;
        }
        artworkLoader.execute(() -> {
            Bitmap bitmap = null;
            HttpURLConnection connection = null;
            try {
                connection = (HttpURLConnection) new URL(url).openConnection();
                connection.setConnectTimeout(8000);
                connection.setReadTimeout(8000);
                try (InputStream in = connection.getInputStream()) {
                    bitmap = BitmapFactory.decodeStream(in);
                }
            } catch (Exception ignored) {
            } finally {
                if (connection != null) {
                    connection.disconnect();
                }
            }
            Bitmap result = bitmap;
            main.post(() -> {
                if (url.equals(artworkUrl)) {
                    artwork = result;
                    publishState();
                    refreshNotification();
                }
            });
        });
    }

    private void acquireWakeLock() {
        if (!wakeLock.isHeld()) {
            wakeLock.acquire();
        }
    }

    private void releaseWakeLock() {
        if (wakeLock.isHeld()) {
            wakeLock.release();
        }
    }

    private void requestFocus() {
        if (hasFocus) {
            return;
        }
        int result;
        if (Build.VERSION.SDK_INT >= 26) {
            if (focusRequest == null) {
                AudioAttributes attributes = new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                        .build();
                focusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                        .setAudioAttributes(attributes)
                        .setOnAudioFocusChangeListener(focusListener)
                        .build();
            }
            result = audio.requestAudioFocus(focusRequest);
        } else {
            result = audio.requestAudioFocus(focusListener, AudioManager.STREAM_MUSIC,
                    AudioManager.AUDIOFOCUS_GAIN);
        }
        hasFocus = result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
    }

    private void abandonFocus() {
        if (!hasFocus) {
            return;
        }
        if (Build.VERSION.SDK_INT >= 26) {
            audio.abandonAudioFocusRequest(focusRequest);
        } else {
            audio.abandonAudioFocus(focusListener);
        }
        hasFocus = false;
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        stopSelf();
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        releaseWakeLock();
        abandonFocus();
        if (session != null) {
            session.setActive(false);
            session.release();
        }
        artworkLoader.shutdownNow();
        stopForeground(true);
        super.onDestroy();
    }
}
