package com.prymz.meshmaps;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class MeshMapsAppUpdaterTest {

    @Test
    public void enforcesStrictInitialGithubHttpsAllowlist() {
        assertTrue(
            MeshMapsAppUpdater.isAllowedInitialGithubUrl(
                "https://api.github.com/repos/Prymz1/MeshMaps/releases/latest"
            )
        );
        assertTrue(
            MeshMapsAppUpdater.isAllowedInitialGithubUrl(
                "https://api.github.com/repos/Prymz1/MeshMaps/releases/tags/rolling-main"
            )
        );
        assertTrue(
            MeshMapsAppUpdater.isAllowedInitialGithubUrl(
                "https://github.com/Prymz1/MeshMaps/releases/download/v3.9.4/MeshMaps-Android-v3.9.4.apk"
            )
        );

        // Reject cleartext HTTP, foreign repos, userinfo spoofing, custom ports, and arbitrary domains
        assertFalse(
            MeshMapsAppUpdater.isAllowedInitialGithubUrl(
                "http://api.github.com/repos/Prymz1/MeshMaps/releases/latest"
            )
        );
        assertFalse(
            MeshMapsAppUpdater.isAllowedInitialGithubUrl(
                "https://api.github.com/repos/Attacker/MeshMaps/releases/latest"
            )
        );
        assertFalse(
            MeshMapsAppUpdater.isAllowedInitialGithubUrl(
                "https://github.com/EvilOrg/MeshMaps/releases/download/v3.9.4/MeshMaps-Android.apk"
            )
        );
        assertFalse(
            MeshMapsAppUpdater.isAllowedInitialGithubUrl(
                "https://user:pass@api.github.com/repos/Prymz1/MeshMaps/releases/latest"
            )
        );
        assertFalse(
            MeshMapsAppUpdater.isAllowedInitialGithubUrl(
                "https://api.github.com:8443/repos/Prymz1/MeshMaps/releases/latest"
            )
        );
        assertFalse(
            MeshMapsAppUpdater.isAllowedInitialGithubUrl(
                "https://192.168.1.50/MeshMaps-Android.apk"
            )
        );
        assertFalse(MeshMapsAppUpdater.isAllowedInitialGithubUrl(null));
    }

    @Test
    public void enforcesStrictRedirectHostAllowlist() {
        assertTrue(
            MeshMapsAppUpdater.isAllowedRedirectGithubUrl(
                "https://objects.githubusercontent.com/github-production-release-asset-123/MeshMaps.apk"
            )
        );
        assertTrue(
            MeshMapsAppUpdater.isAllowedRedirectGithubUrl(
                "https://release-assets.githubusercontent.com/release/MeshMaps-Android.apk"
            )
        );
        assertTrue(
            MeshMapsAppUpdater.isAllowedRedirectGithubUrl(
                "https://github.com/Prymz1/MeshMaps/releases/download/v3.9.4/MeshMaps-Android.apk"
            )
        );

        assertFalse(
            MeshMapsAppUpdater.isAllowedRedirectGithubUrl(
                "http://objects.githubusercontent.com/github-production-release-asset-123/MeshMaps.apk"
            )
        );
        assertFalse(
            MeshMapsAppUpdater.isAllowedRedirectGithubUrl(
                "https://objects.githubusercontent.com.evil.example/MeshMaps.apk"
            )
        );
        assertFalse(
            MeshMapsAppUpdater.isAllowedRedirectGithubUrl(
                "https://user@objects.githubusercontent.com/MeshMaps.apk"
            )
        );
        assertFalse(
            MeshMapsAppUpdater.isAllowedRedirectGithubUrl(
                "https://objects.githubusercontent.com:8443/MeshMaps.apk"
            )
        );
    }

    @Test
    public void normalizesAndExtractsSha256FromSumsFile() {
        String digest = "7e86624e8730551783ba179a893b217abcb78209a0c7e8744e5f3b802a4d62ca";
        assertEquals(digest, MeshMapsAppUpdater.normalizeSha256("sha256:" + digest.toUpperCase()));
        assertEquals(digest, MeshMapsAppUpdater.normalizeSha256("  " + digest + "  "));
        assertEquals("", MeshMapsAppUpdater.normalizeSha256("sha256:not-valid-hex"));
        assertEquals("", MeshMapsAppUpdater.normalizeSha256("abcd"));

        String sums =
            "7e86624e8730551783ba179a893b217abcb78209a0c7e8744e5f3b802a4d62ca  MeshMaps-Android.apk\n" +
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef  MeshMaps-Android-v3.9.4.apk\n";
        assertEquals(
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            MeshMapsAppUpdater.extractSha256ForAsset(sums, "MeshMaps-Android-v3.9.4.apk")
        );
        assertEquals(digest, MeshMapsAppUpdater.extractSha256ForAsset(sums, "MeshMaps-Android.apk"));
        assertEquals("", MeshMapsAppUpdater.extractSha256ForAsset(sums, "Other.apk"));
    }

    @Test
    public void validatesSemverAntiDowngradeAndUpdateEligibility() {
        assertTrue(MeshMapsAppUpdater.compareSemver("v3.9.4", "3.9.3") > 0);
        assertTrue(MeshMapsAppUpdater.compareSemver("3.10.0", "3.9.9") > 0);
        assertEquals(0, MeshMapsAppUpdater.compareSemver("v3.9.3", "3.9.3"));
        assertTrue(MeshMapsAppUpdater.compareSemver("3.9.2", "3.9.3") < 0);

        assertTrue(MeshMapsAppUpdater.isArchiveUpgradeAllowed(30903L, 30904L));
        assertTrue(MeshMapsAppUpdater.isArchiveUpgradeAllowed(30903L, 30903L));
        assertFalse(MeshMapsAppUpdater.isArchiveUpgradeAllowed(30903L, 30902L));
        assertFalse(MeshMapsAppUpdater.isArchiveUpgradeAllowed(0L, 30904L));

        String shaA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        String shaB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

        assertTrue(
            MeshMapsAppUpdater.shouldOfferUpdate("stable", 30903L, "3.9.3", 30904L, "3.9.4", shaA, "")
        );
        assertFalse(
            MeshMapsAppUpdater.shouldOfferUpdate("stable", 30904L, "3.9.4", 30904L, "3.9.4", shaA, shaA)
        );
        assertFalse(
            MeshMapsAppUpdater.shouldOfferUpdate("stable", 30904L, "3.9.4", 30903L, "3.9.3", shaA, shaA)
        );
        // Rolling preview build upgrading cleanly to final matching stable version
        assertTrue(
            MeshMapsAppUpdater.shouldOfferUpdate("stable", 30904L, "3.9.4-main.1234abc", 30904L, "3.9.4", shaA, "")
        );
        // Preview channel rolling updates on same versionCode when git commit suffix/sha changes
        assertTrue(
            MeshMapsAppUpdater.shouldOfferUpdate(
                "preview", 30904L, "3.9.4-main.1111111", 30904L, "3.9.4-main.2222222", shaB, shaA
            )
        );
    }
}
