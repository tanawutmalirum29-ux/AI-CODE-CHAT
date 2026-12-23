package dev.aicc.server;

import android.content.Context;
import android.content.pm.PackageManager;
import org.json.JSONObject;
import java.io.*;
import java.nio.file.Files;
import java.util.Map;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/** Only native code extracted by PackageManager is executable. Site files are
 * shipped in the signed APK and replaced independently of the private data. */
final class RuntimeFiles {
    static File home(Context c) { return new File(c.getNoBackupFilesDir(), "state"); }

    static JSONObject read(Context c, String file) throws Exception {
        return new JSONObject(new String(Files.readAllBytes(new File(home(c),file).toPath()), "UTF-8"));
    }

    private static void remove(File dir) throws IOException {
        File[] files = dir.listFiles();
        if (files != null) for (File file : files) remove(file);
        Files.deleteIfExists(dir.toPath());
    }

    private static File unpack(Context c) throws IOException, PackageManager.NameNotFoundException {
        long updated = c.getPackageManager().getPackageInfo(c.getPackageName(),0).lastUpdateTime;
        File base = new File(c.getNoBackupFilesDir(), "web");
        File site = new File(base, "site-" + updated);
        if (site.isDirectory()) return site;
        File work = new File(base, "installing");
        remove(work);
        if (!work.mkdirs()) throw new IOException();
        String prefix = work.getCanonicalPath() + File.separator;
        try (ZipInputStream zip = new ZipInputStream(new BufferedInputStream(c.getAssets().open("site.zip")))) {
            ZipEntry item;
            byte[] buf = new byte[65536];
            while ((item = zip.getNextEntry()) != null) {
                if (item.isDirectory()) continue;
                File file = new File(work, item.getName());
                if (!file.getCanonicalPath().startsWith(prefix)) throw new IOException();
                file.getParentFile().mkdirs();
                try (FileOutputStream out = new FileOutputStream(file)) {
                    int n;
                    while ((n = zip.read(buf)) != -1) out.write(buf,0,n);
                }
            }
        }
        if (!new File(work,"self-hosted/gateway.mjs").isFile() || !work.renameTo(site)) throw new IOException();
        File[] old = base.listFiles();
        if (old != null) for (File file : old) if (!file.equals(site)) remove(file);
        return site;
    }

    static Process start(Context c) throws Exception {
        String lib = c.getApplicationInfo().nativeLibraryDir;
        ProcessBuilder builder = new ProcessBuilder(lib+"/libnode_exec.so","self-hosted/gateway.mjs");
        builder.directory(unpack(c));
        Map<String,String> env = builder.environment();
        env.clear();
        env.put("PATH","/system/bin");
        env.put("HOME",c.getNoBackupFilesDir().getPath());
        env.put("TMPDIR",c.getCacheDir().getPath());
        env.put("LD_LIBRARY_PATH",lib);
        env.put("NODE_OPTIONS","--use-bundled-ca");
        env.put("NODE_ENV","production");
        env.put("AICC_HOME",home(c).getPath());
        env.put("AICC_CONNECTOR",lib+"/libtunnel_exec.so");
        // Drain both pipes without forwarding Node or connector logs to logcat.
        builder.redirectErrorStream(true);
        return builder.start();
    }
}
