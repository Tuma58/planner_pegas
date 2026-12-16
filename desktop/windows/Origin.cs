using System;

internal static class Origin
{
    internal static bool Allowed(string address) =>
        Uri.TryCreate(address, UriKind.Absolute, out var u)
        && u.Scheme == Uri.UriSchemeHttps && u.Port == 443
        && u.UserInfo.Length == 0
        && u.IdnHost.Equals("desktop.planner.pegasavto.ru", StringComparison.OrdinalIgnoreCase);
}
