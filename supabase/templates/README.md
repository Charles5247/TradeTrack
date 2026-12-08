# Password recovery email

The hosted Supabase Auth **Reset password** template is configured in the Supabase dashboard, not by deploying this repository file. Use `recovery.html` as its HTML body and set the subject to `Reset your TracKasuwa password` in Authentication → Emails → Templates → Reset password for the same Supabase project used by the production app. Keep the configured Resend SMTP sender `notifications@send.trackasuwa.com`.

The template sends users directly to `https://www.trackasuwa.com/reset-password` with a one-time token hash. The page calls `verifyOtp` after the user opens the link. This avoids a `ConfirmationURL` being consumed by mail-link preview or scanning before the user reaches the app. The public logo is an image URL; its text alternative displays when an email client blocks remote images.

After saving the hosted template, request **one new** recovery email for a test account and open the newest link promptly. Verify that the password form appears, save a new password, then sign in with it. Existing links cannot be repaired or reused. An `otp_expired` redirect comes from Supabase Auth before the app receives a session; inspect Auth logs and the configured OTP expiry if a newly requested link fails immediately. Never paste a recovery URL or token into support chats or logs.
