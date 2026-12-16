using System;
using System.IO;
foreach (var line in File.ReadLines(args[0])) {
    var parts = line.Split(' ', 2);
    if (Origin.Allowed(parts[1]) != (parts[0] == "yes")) throw new Exception(line);
}
Console.WriteLine("Windows policy OK");
