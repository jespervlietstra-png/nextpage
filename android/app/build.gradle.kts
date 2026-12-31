import java.util.Properties
import org.gradle.api.GradleException

plugins {
    id("com.android.application")
}

// The key the APK is signed with. Every update must be signed with the same key,
// or the phone refuses it, so keystore.properties and the .jks file must be kept.
val keystore = Properties().apply {
    val file = rootProject.file("keystore.properties")
    if (file.exists()) file.inputStream().use { load(it) }
}

// Where the web app is hosted: `appUrl=https://...` in local.properties.
val local = Properties().apply {
    val file = rootProject.file("local.properties")
    if (file.exists()) file.inputStream().use { load(it) }
}

android {
    namespace = "app.nextpage"
    compileSdk = 37

    defaultConfig {
        applicationId = "app.nextpage.android"
        minSdk = 26
        // 37 (Android 17): needed for the page's folder picker (showDirectoryPicker) to reach onShowFileChooser.
        targetSdk = 37
        versionCode = 7
        versionName = "1.6"
        // Like the Windows app, this loads the hosted app, so web changes arrive without a new APK.
        // `-PdevServer` builds a separate test app ("Nextpage test") that loads the PC's
        // development server instead, over USB (`adb reverse tcp:5173 tcp:5173`).
        val devServer = project.hasProperty("devServer")
        val origin = if (devServer) "http://localhost:5173" else local.getProperty("appUrl")?.trimEnd('/')
            ?: throw GradleException("Add appUrl=https://<your hosted Nextpage> to android/local.properties, or build with -PdevServer")
        buildConfigField("String", "APP_URL", "\"$origin/\"")
        buildConfigField("String", "APP_ORIGIN", "\"$origin\"")
        if (devServer) {
            applicationIdSuffix = ".devtest"
            resValue("string", "app_name", "Nextpage test")
        } else {
            resValue("string", "app_name", "Nextpage")
        }
        // `-PwebDebug` (and the test app) can be inspected from a PC over USB.
        buildConfigField("boolean", "WEB_DEBUG", if (project.hasProperty("webDebug") || devServer) "true" else "false")
    }

    buildFeatures {
        buildConfig = true
        resValues = true
    }

    signingConfigs {
        if (keystore.isNotEmpty()) {
            create("release") {
                storeFile = rootProject.file(keystore.getProperty("storeFile"))
                storePassword = keystore.getProperty("storePassword")
                keyAlias = keystore.getProperty("keyAlias")
                keyPassword = keystore.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            if (keystore.isNotEmpty()) signingConfig = signingConfigs.getByName("release")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation("androidx.core:core:1.17.0")
    implementation("androidx.activity:activity:1.11.0")
    implementation("androidx.media:media:1.7.1")
    implementation("androidx.webkit:webkit:1.17.1")
}
