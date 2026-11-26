Shop POS 1.0.0 for Windows.
This installer puts Shop POS on this Windows user account. It does not need Node, a browser, or an internet connection after installation.
Updating: close Shop POS, then run the new setup. Shop records, passwords and the cloud connection are kept; the first opening after an update takes 1-2 minutes while the app checks its files. The previous program is kept until the next update.
Shop records are stored at %LOCALAPPDATA%\Programs\SalamTech\ShopPOSData\1.0.0. Setup never changes or deletes that folder. Uninstalling also keeps it, and installing again uses it again.
The first launch on a new computer asks for an Admin password and a Salesperson password. Use two different passwords, 8 to 128 characters. Common passwords are rejected. Keep both passwords. They cannot be recovered by the vendor.
This build is linked to the shop Supabase project. Sales and stock still stay on this computer when the internet is down. The service-role key and database password are not included.
This build is not code-signed. Windows may show an unknown-publisher prompt. The installer does not open the app by itself.
