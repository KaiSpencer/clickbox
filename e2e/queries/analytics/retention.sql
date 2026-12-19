WITH visits AS (
    SELECT user_id, groupArray(toDate(occurred_at)) AS days
    FROM activity
    WHERE workspace_id = {workspaceId:UInt64}
    GROUP BY user_id
)
SELECT arrayMin(days) AS cohort,
       count() AS users,
       countIf(arrayExists(day -> day = addDays(arrayMin(days), 7), days)) AS retained
FROM visits
GROUP BY cohort
ORDER BY cohort
