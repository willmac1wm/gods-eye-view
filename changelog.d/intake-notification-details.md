- Include the customer's submitted `details` text in shared `/intake` Slack and
  email notifications across all five intake services as a trailing `Details:`
  line, omitting the line when details are empty or whitespace-only and
  truncating notification text past 500 characters with an ellipsis (`…`) while
  preserving the full stored submission.
