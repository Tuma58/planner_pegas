using System;
using System.IO;
using System.Security.Cryptography.X509Certificates;
using System.Security.Cryptography;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal static class Program
{
    // Одноразовый ключ совместимости, без программной замены при сбое TPM.
    private static bool ProbeHardware()
    {
        try {
            using var key = CngKey.Create(CngAlgorithm.Rsa, null,
                new CngKeyCreationParameters {
                    Provider = CngProvider.MicrosoftPlatformCryptoProvider,
                    ExportPolicy = CngExportPolicies.None,
                    KeyUsage = CngKeyUsages.Signing,
                    Parameters = { new CngProperty("Length", BitConverter.GetBytes(2048), CngPropertyOptions.None) }
                });
            using var signer = new RSACng(key);
            return VerifyPss(signer);
        } catch (CryptographicException) { return false; }
    }

    private static bool VerifyPss(RSACng rsa)
    {
        var challenge = RandomNumberGenerator.GetBytes(32);
        var signature = rsa.SignData(challenge, HashAlgorithmName.SHA256, RSASignaturePadding.Pss);
        return rsa.VerifyData(challenge, signature, HashAlgorithmName.SHA256, RSASignaturePadding.Pss);
    }

    private static string? ManagedFingerprint()
    {
        using var store = new X509Store(StoreName.My, StoreLocation.CurrentUser);
        store.Open(OpenFlags.ReadOnly | OpenFlags.OpenExistingOnly);
        string? selected = null;
        foreach (var cert in store.Certificates) {
            using (cert) {
                if (cert.GetNameInfo(X509NameType.SimpleName,false) != "Pegas Planner Desktop"
                    || !cert.HasPrivateKey || cert.NotAfter <= DateTime.Now || cert.NotBefore > DateTime.Now) continue;
                using var rsa = cert.GetRSAPrivateKey();
                if (rsa is not RSACng cng || cng.KeySize is not (2048 or 3072 or 4096)
                    || cng.Key.Provider != CngProvider.MicrosoftPlatformCryptoProvider
                    || cng.Key.ExportPolicy != CngExportPolicies.None) continue;
                if (!VerifyPss(cng)) return null;
                if (selected != null) return null;
                selected = cert.GetCertHashString(HashAlgorithmName.SHA256);
            }
        }
        return selected;
    }

    [STAThread]
    static int Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "--test-hardware") return ProbeHardware() ? 0 : 2;
        ApplicationConfiguration.Initialize();
        const string title = "Пегас-Планер · пилот · desktop.planner.pegasavto.ru";
        bool test=args.Length==1 && args[0]=="--test-identity";
        if (!Publisher.Verified()) {
            if (!test) MessageBox.Show("Подпись издателя не подтверждена. Обратитесь в ИТ.", title);
            return 3;
        }
        string? fingerprint;
        try { fingerprint = ManagedFingerprint(); }
        catch (CryptographicException) { fingerprint = null; }
        if (test) return fingerprint==null ? 4 : 0;
        if (fingerprint == null) {
            MessageBox.Show("Нужен один сертификат Планера в TPM. Обратитесь в ИТ. Обычный браузер доступен.", title);
            return 2;
        }
        if (MessageBox.Show("Подключиться и зарегистрировать ключ? Сверьте SHA-256 с администратором.\n" + fingerprint,
            title, MessageBoxButtons.OKCancel, MessageBoxIcon.Information, MessageBoxDefaultButton.Button2) != DialogResult.OK)
            return 0;

        using var form = new Form { Text = title, Width = 1180, Height = 760 };
        using var browser = new WebView2 { Dock = DockStyle.Fill, AllowExternalDrop = false };
        form.Controls.Add(browser);
        form.Shown += async (_, _) => {
            try {
                var folder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                                          "PegasPlannerPilot", "WebView");
                var env = await CoreWebView2Environment.CreateAsync(null, folder);
                var options = env.CreateCoreWebView2ControllerOptions();
                options.IsInPrivateModeEnabled = true;
                await browser.EnsureCoreWebView2Async(env, options);
                var web = browser.CoreWebView2;
                web.Settings.AreDevToolsEnabled = false;
                web.Settings.AreDefaultContextMenusEnabled = false;
                web.Settings.AreBrowserAcceleratorKeysEnabled = false;
                web.Settings.AreHostObjectsAllowed = false;
                web.Settings.IsWebMessageEnabled = false;
                web.Settings.IsGeneralAutofillEnabled = false;
                web.Settings.IsPasswordAutosaveEnabled = false;
                web.NavigationStarting += (_, e) => e.Cancel = !Origin.Allowed(e.Uri);
                web.FrameNavigationStarting += (_, e) => e.Cancel = !Origin.Allowed(e.Uri);
                web.NewWindowRequested += (_, e) => e.Handled = true;
                web.DownloadStarting += (_, e) => e.Cancel = true;
                web.PermissionRequested += (_, e) => e.State = CoreWebView2PermissionState.Deny;
                web.LaunchingExternalUriScheme += (_, e) => e.Cancel = true;
                web.ServerCertificateErrorDetected += (_, e) => e.Action = CoreWebView2ServerCertificateErrorAction.Cancel;
                web.ClientCertificateRequested += (_, e) => {
                    e.Handled = true;
                    if (e.IsProxy || e.Port != 443 ||
                        !string.Equals(e.Host, "desktop.planner.pegasavto.ru", StringComparison.OrdinalIgnoreCase)) return;
                    foreach (var candidate in e.MutuallyTrustedCertificates) {
                        using var cert = candidate.ToX509Certificate2();
                        if (cert.GetCertHashString(HashAlgorithmName.SHA256) != fingerprint) continue;
                        e.SelectedCertificate = candidate;
                        break;
                    }
                };
                web.Navigate("https://desktop.planner.pegasavto.ru/");
            } catch (Exception) {
                MessageBox.Show("Не удалось запустить защищённое окно. Проверьте WebView2 Runtime.", title);
                form.Close();
            }
        };
        Application.Run(form);
        return 0;
    }
}
