## Armux Terminal v0.12.14

### 내가 보내지 않은 말이 내 말풍선으로 뜨던 버그

Claude Code 는 백그라운드 작업이 끝났다는 알림 같은 것을 "사용자 메시지" 자리에
끼워 넣습니다. 그걸 그대로 그려서, 쓴 적도 없는 글이 내 말풍선으로 잔뜩 쌓였습니다.

```
<task-notification>
<task-id>b2cozh8jp</task-id>
<status>completed</status>
<summary>Background command "…" completed (exit code 0)</summary>
</task-notification>
```

- 이제 **가운데 작은 소식 줄**로 뜹니다 — `작업 알림 · Background command "…" completed`
- 대화가 길어져 요약으로 이어 붙은 자리(`This session is being continued…`)도 같은
  소식 줄이고, **눌러서 본문**을 펼쳐 볼 수 있습니다
- 훅이 끼워 넣는 다른 알림들도 같은 방식으로 가려냅니다
- 소식과 진짜 내 글이 한 메시지에 섞여 있으면, 소식만 따로 빼고 내 글은 말풍선으로

---

앱만 올리면 반영됩니다.
