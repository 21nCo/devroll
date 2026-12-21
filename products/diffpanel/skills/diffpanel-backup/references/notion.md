# Notion handoff

## Stage the export

- Use the paths from the selected Diffpanel event or its recovered `lastExport`. Copy both files to a private temporary directory before inspection and upload. Check the JSON schema (`diffpanel.export/1`), review ID and revision (`request` for a whole review or `review` for a single report), and scope including `scope.itemId` for a single report. Check that the export timestamp in the HTML footer matches JSON's `exportedAt`.
- Diffpanel can replace the files at the same paths on re-export. Read `get_decisions` around staging and check for newer exports occupying those paths. If a newer event owns the files, or the review has advanced and you cannot verify which event produced the files, use an already verified private copy for the original sequence or report that the export was superseded. Never attach newer files to an older attempt. Remove your temporary copies when finished with them.

## Attach files and write the page

- Find or create one row in the supplied destination for this review ID, revision and export sequence. Use that tuple as a retry key within the source review library. Where several libraries use the same destination, include the configured source identity in the key. Record it on the row at creation, for example as a suffix of the title, and retain the row ID for retries. If the lookup is ambiguous, stop before writing.
- Use the connected Notion tools to upload both local files to the Files property. Reuse any completed upload for the same staged file. On property updates preserve unrelated existing attachments. Read back the row and verify that the two files are attached before reporting `uploaded`. Use the row's page URL, never a temporary file URL.
- Write the generated summary in the row's page body. Use native text blocks and link report titles to the generated URLs. The report links open on the machine that can reach Diffpanel, and the attached HTML opens offline. Verify the summary on the page before reporting `summary_written`.

## Recover and report failures

- Serialize work for the same export key. A matching `summary_written` means the backup is complete. A matching `uploaded`, or a failed summary with verified files, resumes at the summary stage without another `uploading` or file upload. If the upload was only partly completed, resume the missing work on the same row.
- On a timeout, rate limit or transient Notion failure, check which operation landed before retrying, particularly row creation, Files updates and summary appends. Resume from the verified read-back and retry a transient failure once, honoring any supplied retry delay. Verify the exact summary before appending again. If a partial write landed, fill in only the missing content. If the outcome cannot be verified, stop and report `failed` with the reason and any known page URL. Permission, configuration and data handling failures require correction before retry.
- If `backup_status` itself fails, check the status for this sequence before retrying the pending status. If still unavailable, tell the caller the last verified Notion state. Resume from it when Diffpanel is reachable.
