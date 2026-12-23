package dev.aicc.server;

final class Health {
    static long delay(int failures) { return 1000L << Math.min(5,Math.max(0,failures-1)); }
    static String label(String status, String tunnel) {
        if ("wifi-blocked".equals(tunnel)) return "กำลังรอ Wi-Fi";
        if ("offline".equals(status) || "offline".equals(tunnel)) return "เครือข่ายออฟไลน์";
        if ("recovering".equals(status)) return "กำลังกู้คืน";
        if ("starting".equals(status)) return "กำลังเริ่มระบบ";
        if (!"online".equals(tunnel) && !"local".equals(tunnel)) return "กำลังเชื่อมต่อ Cloudflare";
        if ("idle".equals(status)) return "พร้อมรับคำขอ";
        return "local".equals(tunnel) ? "พร้อมใช้ในเครื่อง" : "เชื่อมต่อ Cloudflare แล้ว";
    }
}
