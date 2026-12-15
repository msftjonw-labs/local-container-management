using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Xml;
using System.Xml.Linq;

[DataContract]
internal sealed class Credential
{
    [DataMember] public string name;
    [DataMember] public string value;
}

internal static class Credentials
{
    private static string Decode(string value)
    {
        return Regex.Replace(value, "_x([0-9a-fA-F]{4})_", match =>
            ((char)Convert.ToInt32(match.Groups[1].Value, 16)).ToString());
    }

    private static int Main()
    {
        try
        {
            string path = Environment.GetEnvironmentVariable("LocalContainerManagement__Credentials");
            var settings = new XmlReaderSettings { DtdProcessing = DtdProcessing.Prohibit, XmlResolver = null, MaxCharactersInDocument = 1024 * 1024 };
            XDocument document;
            using (var reader = XmlReader.Create(path, settings)) document = XDocument.Load(reader);
            XNamespace ns = "http://schemas.microsoft.com/powershell/2004/04";
            if (document.Root == null || document.Root.Name != ns + "Objs") throw new InvalidDataException();
            var values = new List<Credential>();
            foreach (var item in document.Root.Elements().SelectMany(element =>
                element.Element(ns + "LST") == null ? new[] { element } : element.Element(ns + "LST").Elements()))
            {
                var properties = item.Element(ns + "Props");
                if (item.Name != ns + "Obj" || properties == null) throw new InvalidDataException();
                var types = item.Element(ns + "TN");
                var reference = item.Element(ns + "TNRef");
                if (types == null && reference != null)
                    types = document.Descendants(ns + "TN").SingleOrDefault(element =>
                        (string)element.Attribute("RefId") == (string)reference.Attribute("RefId"));
                if (types == null || !types.Elements(ns + "T").Any(element =>
                    element.Value == "System.Management.Automation.PSCredential")) throw new InvalidDataException();
                var user = properties.Elements(ns + "S").Single(element => (string)element.Attribute("N") == "UserName");
                var password = properties.Elements(ns + "SS").Single(element => (string)element.Attribute("N") == "Password");
                string hex = password.Value;
                if (hex.Length == 0 || hex.Length % 2 != 0) throw new InvalidDataException();
                byte[] encrypted = new byte[hex.Length / 2];
                for (int index = 0; index < encrypted.Length; index++)
                    encrypted[index] = Convert.ToByte(hex.Substring(index * 2, 2), 16);
                byte[] decrypted = ProtectedData.Unprotect(encrypted, null, DataProtectionScope.CurrentUser);
                try
                {
                    if (decrypted.Length % 2 != 0) throw new InvalidDataException();
                    values.Add(new Credential { name = Decode(user.Value), value = Encoding.Unicode.GetString(decrypted) });
                }
                finally { Array.Clear(decrypted, 0, decrypted.Length); }
                if (values.Count > 64) throw new InvalidDataException();
            }
            if (values.Count == 0) throw new InvalidDataException();
            new DataContractJsonSerializer(typeof(List<Credential>)).WriteObject(Console.OpenStandardOutput(), values);
            return 0;
        }
        catch
        {
            Console.Error.WriteLine("Cannot decrypt LCM credentials for the current Windows account.");
            return 1;
        }
    }
}
