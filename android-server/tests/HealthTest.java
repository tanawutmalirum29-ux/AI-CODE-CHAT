package dev.aicc.server;

public class HealthTest {
    public static void main(String[] args) {
        assert Health.delay(1)==1000 && Health.delay(2)==2000 && Health.delay(100)==32000;
        assert Health.label("idle","wifi-blocked").contains("Wi-Fi");
        assert Health.label("online","reconnecting").contains("กำลัง");
        assert Health.label("offline","online").contains("ออฟไลน์");
        assert Health.label("recovering","local").contains("กู้คืน");
        assert Health.label("online","local").contains("เครื่อง");
        assert Health.label("idle","online").contains("พร้อม");
    }
}
