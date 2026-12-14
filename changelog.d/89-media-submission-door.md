- Resident media submission door: a standing form at `/submit` (modeled on
  6abc's JoinTheAction) takes a storm video or photo with name, phone,
  location and time of media — and one plain-English license checkbox whose
  grant is enforced on the server: a submission without the box checked is
  rejected and nothing is stored. Accepted files land in the private
  `.gev-data/media-submissions/` store with a metadata record carrying the
  license text and grant timestamp, marked pending review; nothing is
  posted, emailed or sent anywhere automatically (willmac1wm, #89).
