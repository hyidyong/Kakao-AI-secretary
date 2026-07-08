import express from "express";
import dotenv from "dotenv";
import OpenAI from "openai";
import { createClient } from "@supabase/supabase-js";

dotenv.config();

const app = express();
app.use(express.json());

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
});

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

app.get("/", (req, res) => {
  res.send("AI Secretary server is running!");
});

app.post("/kakao", async (req, res) => {
  const startedAt = Date.now();

  try {
    const userText = req.body.userRequest?.utterance || "";
    const userId = req.body.userRequest?.user?.id || "test-user";

    console.log("KAKAO REQUEST:", userText);

    const recentConflict = await getLatestUnresolvedConflict(userId);

    if (recentConflict && isConflictResolveQuery(userText)) {
      const text = await handleConflictResolution(
        userId,
        userText,
        recentConflict
      );
      console.log("KAKAO RESPONSE TIME:", Date.now() - startedAt, "ms");
      return res.json(kakaoText(text));
    }

    if (isDeleteTaskQuery(userText)) {
      const text = await handleDeleteTask(userId, userText);
      console.log("KAKAO RESPONSE TIME:", Date.now() - startedAt, "ms");
      return res.json(kakaoText(text));
    }

    if (isTodayQuery(userText)) {
      const text = await getTodayChecklist(userId);
      console.log("KAKAO RESPONSE TIME:", Date.now() - startedAt, "ms");
      return res.json(kakaoText(text));
    }

    if (isWeekPlanQuery(userText)) {
      const text = await getWeekPlan(userId);
      console.log("KAKAO RESPONSE TIME:", Date.now() - startedAt, "ms");
      return res.json(kakaoText(text));
    }

    if (isScheduleRangeQuery(userText)) {
      const text = await handleScheduleRangeQuery(userId, userText);
      console.log("KAKAO RESPONSE TIME:", Date.now() - startedAt, "ms");
      return res.json(kakaoText(text));
    }

    let parsedTasks = parseFastSchedule(userText);

    if (!parsedTasks.length) {
      try {
        parsedTasks = await withTimeout(parseNaturalLanguage(userText), 2500);
      } catch (err) {
        console.error("PARSE TIMEOUT OR ERROR:", err.message);

        return res.json(
          kakaoText(
            [
              "일정 분석이 조금 오래 걸려서 저장을 못 했어.",
              "",
              "카카오 응답 시간이 짧아서 그런 것 같아.",
              "조금 더 짧게 다시 보내줘.",
              "",
              "예:",
              "내일 오전 10시 AI 하계 부트캠프 3시간",
              "7월 10일 오후 2시 치과 1시간",
            ].join("\n")
          )
        );
      }
    }

    if (!parsedTasks.length) {
      return res.json(kakaoText("일정이나 할 일로 저장할 내용을 못 찾았어."));
    }

    const rows = parsedTasks.map((task) => ({
      user_id: userId,
      title: task.title,
      type: task.type || "task",
      due_date: task.due_date,
      due_time: normalizeTime(task.due_time),
      duration_minutes: normalizeDuration(task.duration_minutes),
      priority: applyPriorityPolicy(task),
      memo: task.memo || null,
      raw_text: userText,
      status: "todo",
    }));

    const { data: insertedRows, error } = await supabase
      .from("tasks")
      .insert(rows)
      .select("*");

    if (error) {
      return res.json(kakaoText(`DB 저장 실패: ${error.message}`));
    }

    const conflicts = await findConflicts(userId, insertedRows || []);
    await saveConflictRecords(userId, conflicts);

    const conflictNotice = makeConflictNotice(conflicts);

    const reply =
      "✅ 일정 정리해서 저장했어.\n\n" +
      conflictNotice +
      (insertedRows || [])
        .map((t, i) => {
          return `${i + 1}. ${t.title}\n${formatTaskDateTime(t)}\n우선순위: ${
            t.priority
          }`;
        })
        .join("\n\n");

    console.log("KAKAO RESPONSE TIME:", Date.now() - startedAt, "ms");
    return res.json(kakaoText(reply));
  } catch (err) {
    console.error("SERVER ERROR:", err);
    return res.json(kakaoText(`에러 발생: ${err.message}`));
  }
});

/* =========================
   명령 분기
========================= */

function hasSaveIntent(text) {
  const cleaned = String(text).replace(/\s/g, "");

  return (
    cleaned.includes("추가") ||
    cleaned.includes("등록") ||
    cleaned.includes("저장") ||
    cleaned.includes("넣어") ||
    cleaned.includes("해야") ||
    cleaned.includes("해야해") ||
    cleaned.includes("해야돼") ||
    cleaned.includes("가야") ||
    cleaned.includes("가야해") ||
    cleaned.includes("있어") ||
    cleaned.includes("있음") ||
    cleaned.includes("부터") ||
    cleaned.includes("까지")
  );
}

function isTodayQuery(text) {
  const cleaned = String(text).replace(/\s/g, "");
  if (hasSaveIntent(text)) return false;

  return (
    cleaned.includes("오늘일정") ||
    cleaned.includes("오늘할일") ||
    cleaned.includes("오늘뭐") ||
    cleaned.includes("오늘체크리스트") ||
    cleaned.includes("체크리스트")
  );
}

function isWeekPlanQuery(text) {
  const cleaned = String(text).replace(/\s/g, "");
  if (hasSaveIntent(text)) return false;

  return (
    cleaned.includes("이번주계획") ||
    cleaned.includes("이번주로드맵") ||
    cleaned.includes("주간계획") ||
    cleaned.includes("로드맵") ||
    cleaned.includes("계획짜")
  );
}

function isScheduleRangeQuery(text) {
  const cleaned = String(text).replace(/\s/g, "");
  if (hasSaveIntent(text)) return false;

  const hasQueryWord =
    cleaned.includes("알려줘") ||
    cleaned.includes("보여줘") ||
    cleaned.includes("뭐야") ||
    cleaned.includes("조회") ||
    cleaned.includes("정리") ||
    cleaned.includes("리스트") ||
    cleaned.includes("일정");

  const hasRange =
    cleaned.includes("내일") ||
    cleaned.includes("다음주") ||
    cleaned.includes("이번달") ||
    cleaned.includes("다음달") ||
    /\d{1,2}월/.test(cleaned);

  return hasQueryWord && hasRange;
}

function isDeleteTaskQuery(text) {
  const cleaned = String(text).replace(/\s/g, "");

  const hasDeleteWord =
    cleaned.includes("삭제") ||
    cleaned.includes("지워") ||
    cleaned.includes("없애") ||
    cleaned.includes("취소") ||
    cleaned.includes("빼줘") ||
    cleaned.includes("빼");

  const isConflictSpecific =
    cleaned.includes("기존") ||
    cleaned.includes("새일정") ||
    cleaned.includes("새로운일정") ||
    cleaned.includes("겹친") ||
    cleaned.includes("충돌");

  return hasDeleteWord && !isConflictSpecific;
}

function isConflictResolveQuery(text) {
  const cleaned = String(text).replace(/\s/g, "");

  const hasConflictReference =
    cleaned.includes("기존") ||
    cleaned.includes("새일정") ||
    cleaned.includes("새로운일정") ||
    cleaned.includes("새거") ||
    cleaned.includes("아까") ||
    cleaned.includes("겹친") ||
    cleaned.includes("충돌") ||
    cleaned.includes("먼저") ||
    cleaned.includes("둘다");

  const hasAction =
    cleaned.includes("미뤄") ||
    cleaned.includes("옮겨") ||
    cleaned.includes("변경") ||
    cleaned.includes("바꿔") ||
    cleaned.includes("유지") ||
    cleaned.includes("삭제") ||
    cleaned.includes("취소") ||
    cleaned.includes("그대로") ||
    cleaned.includes("먼저") ||
    cleaned.includes("해줘") ||
    cleaned.includes("해");

  return hasConflictReference && hasAction;
}

/* =========================
   빠른 일정 파서
========================= */

function parseFastSchedule(text) {
  const dueDate = extractDateFromText(text);
  const timeInfo = extractTimeInfoFromText(text);
  const title = extractTitleFromText(text);

  if (!dueDate || !title) return [];

  return [
    {
      title,
      type: timeInfo.due_time ? "event" : "task",
      due_date: dueDate,
      due_time: timeInfo.due_time,
      duration_minutes: timeInfo.duration_minutes,
      priority: "medium",
      memo: null,
    },
  ];
}

function extractDateFromText(text) {
  const cleaned = String(text).replace(/\s/g, "");
  const today = getKoreaDate();

  if (cleaned.includes("오늘")) return today;
  if (cleaned.includes("내일")) return addDays(today, 1);
  if (cleaned.includes("모레")) return addDays(today, 2);

  const fullDate = cleaned.match(/(20\d{2})년?(\d{1,2})월(\d{1,2})일/);
  if (fullDate) {
    const year = Number(fullDate[1]);
    const month = Number(fullDate[2]);
    const day = Number(fullDate[3]);
    return makeDateString(year, month, day);
  }

  const monthDate = cleaned.match(/(\d{1,2})월(\d{1,2})일/);
  if (monthDate) {
    const todayDate = new Date(`${today}T00:00:00+09:00`);
    let year = todayDate.getFullYear();
    const month = Number(monthDate[1]);
    const day = Number(monthDate[2]);

    const candidate = new Date(year, month - 1, day);
    const todayLocal = new Date(
      todayDate.getFullYear(),
      todayDate.getMonth(),
      todayDate.getDate()
    );

    if (candidate < todayLocal) year += 1;

    return makeDateString(year, month, day);
  }

  const nextWeekday = cleaned.match(/다음주(월|화|수|목|금|토|일)요일?/);
  if (nextWeekday) {
    return getNextWeekdayDate(today, nextWeekday[1]);
  }

  return null;
}

function extractTimeInfoFromText(text) {
  const cleaned = String(text).replace(/\s/g, "");

  const rangeMatch = cleaned.match(
    /(오전|오후)?(\d{1,2})시(?:(\d{1,2})분)?(?:부터|~|-)(오전|오후)?(\d{1,2})시(?:(\d{1,2})분)?(?:까지)?/
  );

  if (rangeMatch) {
    const startMeridiem = rangeMatch[1] || null;
    const startHour = Number(rangeMatch[2]);
    const startMinute = rangeMatch[3] ? Number(rangeMatch[3]) : 0;
    const endMeridiem = rangeMatch[4] || startMeridiem;
    const endHour = Number(rangeMatch[5]);
    const endMinute = rangeMatch[6] ? Number(rangeMatch[6]) : 0;

    const start = normalizeHourMinute(startHour, startMinute, startMeridiem);
    let end = normalizeHourMinute(endHour, endMinute, endMeridiem);

    if (start && end) {
      let duration = timeToMinutes(end) - timeToMinutes(start);
      if (duration <= 0) duration += 24 * 60;

      return {
        due_time: `${start}:00`,
        duration_minutes: duration,
      };
    }
  }

  const singleTimeMatch = cleaned.match(/(오전|오후)?(\d{1,2})시(?:(\d{1,2})분)?/);

  let dueTime = null;

  if (singleTimeMatch) {
    const meridiem = singleTimeMatch[1] || null;
    const hour = Number(singleTimeMatch[2]);
    const minute = singleTimeMatch[3] ? Number(singleTimeMatch[3]) : 0;
    const normalized = normalizeHourMinute(hour, minute, meridiem);
    dueTime = normalized ? `${normalized}:00` : null;
  }

  const duration = extractDurationMinutes(text);

  return {
    due_time: dueTime,
    duration_minutes: duration,
  };
}

function normalizeHourMinute(hour, minute, meridiem) {
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;

  let h = hour;
  const m = minute;

  if (meridiem === "오후" && h < 12) h += 12;
  if (meridiem === "오전" && h === 12) h = 0;

  if (!meridiem && h >= 1 && h <= 7) h += 12;

  if (h < 0 || h > 23 || m < 0 || m > 59) return null;

  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function extractDurationMinutes(text) {
  const cleaned = String(text).replace(/\s/g, "");

  const hourMinute = cleaned.match(/(\d{1,2})시간(\d{1,2})분/);
  if (hourMinute) return Number(hourMinute[1]) * 60 + Number(hourMinute[2]);

  const hourOnly = cleaned.match(/(\d{1,2})시간/);
  if (hourOnly) return Number(hourOnly[1]) * 60;

  const minuteOnly = cleaned.match(/(\d{1,3})분/);
  if (minuteOnly) return Number(minuteOnly[1]);

  return null;
}

function extractTitleFromText(text) {
  let title = String(text);

  title = title
    .replace(/20\d{2}년/g, " ")
    .replace(/\d{1,2}월\s*\d{1,2}일/g, " ")
    .replace(/오늘/g, " ")
    .replace(/내일/g, " ")
    .replace(/모레/g, " ")
    .replace(/다음주\s*[월화수목금토일]요일?/g, " ")
    .replace(/오전\s*\d{1,2}시(\s*\d{1,2}분)?\s*(부터|~|-)\s*오후\s*\d{1,2}시(\s*\d{1,2}분)?\s*까지?/g, " ")
    .replace(/오후\s*\d{1,2}시(\s*\d{1,2}분)?\s*(부터|~|-)\s*오후\s*\d{1,2}시(\s*\d{1,2}분)?\s*까지?/g, " ")
    .replace(/오전\s*\d{1,2}시(\s*\d{1,2}분)?\s*(부터|~|-)\s*오전\s*\d{1,2}시(\s*\d{1,2}분)?\s*까지?/g, " ")
    .replace(/오후\s*\d{1,2}시(\s*\d{1,2}분)?/g, " ")
    .replace(/오전\s*\d{1,2}시(\s*\d{1,2}분)?/g, " ")
    .replace(/\d{1,2}시(\s*\d{1,2}분)?/g, " ")
    .replace(/\d{1,2}시간\s*\d{1,2}분/g, " ")
    .replace(/\d{1,2}시간/g, " ")
    .replace(/\d{1,3}분/g, " ")
    .replace(/일정/g, " ")
    .replace(/추가해줘/g, " ")
    .replace(/추가/g, " ")
    .replace(/등록해줘/g, " ")
    .replace(/등록/g, " ")
    .replace(/저장해줘/g, " ")
    .replace(/저장/g, " ")
    .replace(/넣어줘/g, " ")
    .replace(/넣어/g, " ")
    .replace(/해야\s*해/g, " ")
    .replace(/해야해/g, " ")
    .replace(/해야돼/g, " ")
    .replace(/해야/g, " ")
    .replace(/가야\s*해/g, " ")
    .replace(/가야해/g, " ")
    .replace(/가야/g, " ")
    .replace(/있어/g, " ")
    .replace(/있음/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!title || title.length < 2) return null;

  return title;
}

/* =========================
   조회 기능
========================= */

async function getTodayChecklist(userId) {
  const today = getKoreaDate();

  const { data, error } = await supabase
    .from("tasks")
    .select("*")
    .eq("user_id", userId)
    .eq("due_date", today)
    .eq("status", "todo")
    .order("due_time", { ascending: true, nullsFirst: false });

  if (error) return `DB 조회 실패: ${error.message}`;

  if (!data || data.length === 0) {
    return `오늘 등록된 일정/할 일이 없어.\n\n📅 기준 날짜: ${today}`;
  }

  return makeChecklistResponse("🌞 오늘의 체크리스트", today, data);
}

async function handleScheduleRangeQuery(userId, text) {
  const range = parseScheduleRange(text);

  if (!range) {
    return "조회할 기간을 못 알아들었어.\n\n예시:\n내일 일정 알려줘\n다음주 일정 알려줘\n7월 일정 보여줘\n다음 달 일정 알려줘";
  }

  const { data, error } = await supabase
    .from("tasks")
    .select("*")
    .eq("user_id", userId)
    .eq("status", "todo")
    .gte("due_date", range.startDate)
    .lte("due_date", range.endDate)
    .order("due_date", { ascending: true })
    .order("due_time", { ascending: true, nullsFirst: false });

  if (error) return `DB 조회 실패: ${error.message}`;

  if (!data || data.length === 0) {
    return `${range.label}에 등록된 일정/할 일이 없어.\n\n📅 기준: ${range.startDate} ~ ${range.endDate}`;
  }

  return makeRangeScheduleResponse(range, data);
}

function makeChecklistResponse(title, dateLabel, tasks) {
  const high = tasks.filter((t) => t.priority === "high");
  const normal = tasks.filter((t) => t.priority !== "high");

  const lines = [title, `📅 ${dateLabel}`, ""];

  if (high.length) {
    lines.push("🔥 우선 처리");
    high.forEach((t) => lines.push(formatTaskLine(t)));
    lines.push("");
  }

  if (normal.length) {
    lines.push("✅ 할 일");
    normal.forEach((t) => lines.push(formatTaskLine(t)));
  }

  return lines.join("\n");
}

function makeRangeScheduleResponse(range, tasks) {
  const grouped = {};

  tasks.forEach((task) => {
    const date = task.due_date || "날짜 미정";
    if (!grouped[date]) grouped[date] = [];
    grouped[date].push(task);
  });

  const lines = [];
  lines.push(`📅 ${range.label}`);
  lines.push(`${range.startDate} ~ ${range.endDate}`);
  lines.push("");

  const highTasks = tasks.filter((t) => t.priority === "high");

  if (highTasks.length) {
    lines.push("🔥 우선순위 높은 일정");
    highTasks.slice(0, 5).forEach((t) => {
      lines.push(`- ${formatTaskDateTime(t)} ${t.title}`);
    });
    lines.push("");
  }

  lines.push("🗓 날짜별 일정");

  Object.keys(grouped)
    .sort()
    .forEach((date) => {
      lines.push(`\n${date}`);
      grouped[date].forEach((task) => {
        lines.push(formatTaskLine(task));
      });
    });

  return lines.join("\n");
}

function parseScheduleRange(text) {
  const cleaned = String(text).replace(/\s/g, "");
  const today = getKoreaDate();

  if (cleaned.includes("내일")) {
    const date = addDays(today, 1);
    return {
      label: "내일 일정",
      startDate: date,
      endDate: date,
    };
  }

  if (cleaned.includes("다음주")) {
    const { startDate, endDate } = getNextWeekRange(today);
    return {
      label: "다음 주 일정",
      startDate,
      endDate,
    };
  }

  if (cleaned.includes("이번달")) {
    const { startDate, endDate } = getMonthRangeFromDate(today, 0);
    return {
      label: "이번 달 일정",
      startDate,
      endDate,
    };
  }

  if (cleaned.includes("다음달")) {
    const { startDate, endDate } = getMonthRangeFromDate(today, 1);
    return {
      label: "다음 달 일정",
      startDate,
      endDate,
    };
  }

  const monthMatch = cleaned.match(/(\d{1,2})월/);

  if (monthMatch) {
    const month = Number(monthMatch[1]);
    if (month >= 1 && month <= 12) {
      const { startDate, endDate, year } = getSpecificMonthRange(today, month);
      return {
        label: `${year}년 ${month}월 일정`,
        startDate,
        endDate,
      };
    }
  }

  return null;
}

/* =========================
   주간 로드맵
========================= */

async function getWeekPlan(userId) {
  const today = getKoreaDate();
  const endDate = addDays(today, 7);

  const { data, error } = await supabase
    .from("tasks")
    .select("*")
    .eq("user_id", userId)
    .eq("status", "todo")
    .gte("due_date", today)
    .lte("due_date", endDate)
    .order("due_date", { ascending: true })
    .order("due_time", { ascending: true, nullsFirst: false });

  if (error) return `DB 조회 실패: ${error.message}`;

  if (!data || data.length === 0) {
    return `이번 주에 등록된 일정/할 일이 없어.\n\n📅 기준: ${today} ~ ${endDate}`;
  }

  const context = buildRoadmapContext(data, today, endDate);
  const fallbackPlan = makeContextualSimpleWeekPlan(context);

  try {
    const gptPlan = await withTimeout(createContextualWeekPlan(context), 2800);

    if (!gptPlan || gptPlan.trim() === "") {
      return fallbackPlan;
    }

    return gptPlan;
  } catch (err) {
    console.error("WEEK PLAN FALLBACK:", err.message);
    return fallbackPlan;
  }
}

function buildRoadmapContext(tasks, today, endDate) {
  const fixedEvents = [];
  const deadlineTasks = [];
  const selfDevelopment = [];
  const flexibleTasks = [];
  const conflicts = [];

  const sorted = [...tasks].sort((a, b) => {
    const dateA = a.due_date || "9999-12-31";
    const dateB = b.due_date || "9999-12-31";
    const timeA = a.due_time || "99:99:99";
    const timeB = b.due_time || "99:99:99";
    return `${dateA} ${timeA}`.localeCompare(`${dateB} ${timeB}`);
  });

  for (const task of sorted) {
    const category = categorizeTask(task);

    const item = {
      id: task.id,
      title: task.title,
      category,
      type: task.type,
      date: task.due_date,
      time: task.due_time ? String(task.due_time).slice(0, 5) : null,
      duration_minutes: task.duration_minutes,
      time_text: formatTaskDateTime(task),
      priority: task.priority,
      memo: task.memo,
    };

    if (category === "external_fixed") fixedEvents.push(item);
    else if (category === "deadline") deadlineTasks.push(item);
    else if (category === "self_development") selfDevelopment.push(item);
    else flexibleTasks.push(item);
  }

  const timed = sorted.filter((t) => t.due_date && t.due_time);

  for (let i = 0; i < timed.length; i++) {
    for (let j = i + 1; j < timed.length; j++) {
      if (timed[i].due_date !== timed[j].due_date) continue;

      if (isOverlapping(timed[i], timed[j])) {
        conflicts.push({
          date: timed[i].due_date,
          a: `${formatTaskDateTime(timed[i])} ${timed[i].title}`,
          b: `${formatTaskDateTime(timed[j])} ${timed[j].title}`,
        });
      }
    }
  }

  return {
    today,
    endDate,
    fixedEvents,
    deadlineTasks,
    selfDevelopment,
    flexibleTasks,
    conflicts,
    allTasks: sorted.map((t) => ({
      title: t.title,
      date: t.due_date,
      time: t.due_time ? String(t.due_time).slice(0, 5) : null,
      duration_minutes: t.duration_minutes,
      time_text: formatTaskDateTime(t),
      priority: t.priority,
      category: categorizeTask(t),
      memo: t.memo,
    })),
  };
}

async function createContextualWeekPlan(context) {
  const response = await openai.chat.completions.create({
    model: "gpt-4o-mini",
    temperature: 0.2,
    max_tokens: 550,
    messages: [
      {
        role: "system",
        content: `
너는 카카오톡 개인 일정 코치다.
사용자의 이번 주 일정을 보고 맥락을 고려한 실행 로드맵을 짠다.

규칙:
- 외부 약속/예약/병원/외식/회의/수업은 가장 우선한다.
- 자기계발은 고정 약속 사이에 배치한다.
- 마감/제출/포폴/과제는 날짜가 가까울수록 우선한다.
- 시작시간과 소요시간이 있으면 반드시 같이 표시한다.
- 시간이 겹치면 조정 필요로 짚는다.
- 700자 이내로 짧게 쓴다.

형식:
📌 이번 주 핵심 판단
🗓 날짜별 로드맵
⚠️ 조정 필요
🔥 오늘 바로 할 것
`,
      },
      {
        role: "user",
        content: JSON.stringify(context),
      },
    ],
  });

  return response.choices?.[0]?.message?.content || "";
}

function makeContextualSimpleWeekPlan(context) {
  const lines = [];

  lines.push("📌 이번 주 빠른 계획");
  lines.push(`📅 ${context.today} ~ ${context.endDate}`);
  lines.push("");

  if (context.fixedEvents.length) {
    lines.push("🔒 먼저 고정할 외부 약속");
    context.fixedEvents.slice(0, 5).forEach((t) => {
      lines.push(`- ${t.time_text} ${t.title}`);
    });
    lines.push("");
  }

  if (context.deadlineTasks.length) {
    lines.push("🔥 마감/제출 우선");
    context.deadlineTasks.slice(0, 5).forEach((t) => {
      lines.push(`- ${t.time_text} ${t.title}`);
    });
    lines.push("");
  }

  if (context.selfDevelopment.length) {
    lines.push("✅ 자기계발");
    context.selfDevelopment.slice(0, 5).forEach((t) => {
      lines.push(`- ${t.time_text} ${t.title}`);
    });
    lines.push("");
  }

  if (context.conflicts.length) {
    lines.push("⚠️ 조정 필요");
    context.conflicts.slice(0, 3).forEach((c) => {
      lines.push(`- ${c.date}: ${c.a} / ${c.b}`);
    });
    lines.push("");
  } else {
    lines.push("⚠️ 조정 필요");
    lines.push("- 큰 충돌 없음");
    lines.push("");
  }

  lines.push("🔥 오늘 바로 할 것");
  lines.push("- 고정 약속 먼저 확인하고, 남는 시간에 medium 작업 1개만 시작하기.");

  return lines.join("\n");
}

/* =========================
   GPT 자연어 파서
========================= */

async function parseNaturalLanguage(text) {
  const today = getKoreaDate();

  const response = await openai.chat.completions.create({
    model: "gpt-4o-mini",
    temperature: 0.1,
    max_tokens: 400,
    messages: [
      {
        role: "system",
        content: `
너는 개인 일정 비서다.
사용자의 자연어 문장을 여러 개의 일정/할 일로 분리한다.

오늘 날짜는 ${today}이다. 한국 시간 기준이다.

반드시 JSON 배열만 출력한다.
마크다운, 설명, 코드블록 금지.

각 항목 형식:
{
  "title": "짧은 할 일 제목",
  "type": "event" 또는 "task",
  "due_date": "YYYY-MM-DD" 또는 null,
  "due_time": "HH:MM" 또는 null,
  "duration_minutes": 숫자 또는 null,
  "priority": "high" 또는 "medium" 또는 "low",
  "memo": "추가 설명" 또는 null
}

규칙:
- 날짜가 상대 표현이면 오늘 날짜 기준으로 계산
- 여러 일이 섞여 있으면 여러 항목으로 나눠
- due_time은 "HH:MM"
- "오전 10시부터 오후 1시까지"는 due_time 10:00, duration_minutes 180
- 외부 약속/병원/치과/피부과/외식/회의/면접/수업/알바/스터디/방문/부트캠프는 high
- 영어/운동/독서/일반 공부는 medium
`,
      },
      {
        role: "user",
        content: text,
      },
    ],
  });

  const content = response.choices?.[0]?.message?.content || "[]";
  return safeJsonParseArray(content);
}

/* =========================
   삭제 기능
========================= */

async function handleDeleteTask(userId, userText) {
  const request = await parseDeleteRequest(userText);
  const candidates = await findDeleteCandidates(userId, request);

  if (!candidates.length) {
    return [
      "삭제할 일정을 못 찾았어.",
      "",
      "조금 더 구체적으로 말해줘.",
      "예시:",
      "오늘 6시 치과 삭제해줘",
      "외식 일정 삭제해줘",
      "포폴 제목 수정 취소해줘",
    ].join("\n");
  }

  if (candidates.length > 1 && request.scope !== "all") {
    const lines = [];
    lines.push("삭제할 일정이 여러 개 잡혔어.");
    lines.push("하나만 더 정확히 말해줘.\n");

    candidates.slice(0, 5).forEach((task, index) => {
      lines.push(`${index + 1}. ${formatTaskDateTime(task)} ${task.title}`);
    });

    lines.push("");
    lines.push("예시: 오늘 18시 치과 삭제해줘");

    return lines.join("\n");
  }

  const targets = request.scope === "all" ? candidates : [candidates[0]];
  const ids = targets.map((task) => task.id);

  const { error } = await supabase
    .from("tasks")
    .update({
      status: "deleted",
      updated_at: new Date().toISOString(),
    })
    .in("id", ids);

  if (error) return `삭제 실패: ${error.message}`;

  await markRelatedConflictsResolved(ids, "일정 삭제로 충돌 처리");

  const lines = [];
  lines.push("🗑️ 일정 삭제 완료");
  lines.push("");

  targets.forEach((task) => {
    lines.push(`- ${formatTaskDateTime(task)} ${task.title}`);
  });

  return lines.join("\n");
}

async function parseDeleteRequest(text) {
  const today = getKoreaDate();

  try {
    const response = await withTimeout(
      openai.chat.completions.create({
        model: "gpt-4o-mini",
        temperature: 0.1,
        max_tokens: 250,
        messages: [
          {
            role: "system",
            content: `
너는 일정 삭제 명령 분석기다.
오늘 날짜는 ${today}이다.

JSON만 출력:
{
  "target_title": "삭제할 핵심 키워드",
  "due_date": "YYYY-MM-DD" 또는 null,
  "due_time": "HH:MM" 또는 null,
  "scope": "one" 또는 "all"
}
`,
          },
          {
            role: "user",
            content: text,
          },
        ],
      }),
      1800
    );

    const content = response.choices?.[0]?.message?.content || "{}";
    const parsed = safeJsonParseObject(content);

    if (parsed && typeof parsed === "object") {
      return {
        target_title: parsed.target_title || fallbackDeleteTarget(text),
        due_date: parsed.due_date || fallbackDeleteDate(text),
        due_time: normalizeTime(parsed.due_time) || fallbackDeleteTime(text),
        scope: parsed.scope === "all" ? "all" : "one",
      };
    }
  } catch (err) {
    console.error("DELETE PARSE FALLBACK:", err.message);
  }

  return {
    target_title: fallbackDeleteTarget(text),
    due_date: fallbackDeleteDate(text),
    due_time: fallbackDeleteTime(text),
    scope: isAllDeleteText(text) ? "all" : "one",
  };
}

async function findDeleteCandidates(userId, request) {
  let query = supabase
    .from("tasks")
    .select("*")
    .eq("user_id", userId)
    .eq("status", "todo")
    .order("due_date", { ascending: true, nullsFirst: false })
    .order("due_time", { ascending: true, nullsFirst: false })
    .limit(100);

  if (request.due_date) query = query.eq("due_date", request.due_date);

  const { data, error } = await query;
  if (error || !data) return [];

  const target = normalizeSearchText(request.target_title || "");
  const requestedTime = request.due_time
    ? String(request.due_time).slice(0, 5)
    : null;

  const filtered = data.filter((task) => {
    const haystack = normalizeSearchText(
      `${task.title || ""} ${task.memo || ""}`
    );

    const titleMatch = target
      ? haystack.includes(target) ||
        target.includes(haystack) ||
        looseTokenMatch(haystack, target)
      : true;

    const timeMatch = requestedTime
      ? String(task.due_time || "").slice(0, 5) === requestedTime
      : true;

    return titleMatch && timeMatch;
  });

  if (!filtered.length && (request.due_date || requestedTime)) {
    return data.filter((task) => {
      const timeMatch = requestedTime
        ? String(task.due_time || "").slice(0, 5) === requestedTime
        : true;

      return timeMatch;
    });
  }

  return filtered;
}

async function markRelatedConflictsResolved(taskIds, note) {
  for (const id of taskIds) {
    await supabase
      .from("task_conflicts")
      .update({
        resolved: true,
        resolution_note: note,
      })
      .or(`existing_task_id.eq.${id},new_task_id.eq.${id}`);
  }
}

/* =========================
   충돌 해결
========================= */

async function getLatestUnresolvedConflict(userId) {
  const { data, error } = await supabase
    .from("task_conflicts")
    .select("*")
    .eq("user_id", userId)
    .eq("resolved", false)
    .order("created_at", { ascending: false })
    .limit(1);

  if (error || !data || data.length === 0) return null;

  const conflict = data[0];

  const { data: tasks, error: taskError } = await supabase
    .from("tasks")
    .select("*")
    .in("id", [conflict.existing_task_id, conflict.new_task_id]);

  if (taskError || !tasks || tasks.length < 2) return null;

  const existingTask = tasks.find((t) => t.id === conflict.existing_task_id);
  const newTask = tasks.find((t) => t.id === conflict.new_task_id);

  if (!existingTask || !newTask) return null;

  return {
    ...conflict,
    existingTask,
    newTask,
  };
}

async function handleConflictResolution(userId, userText, conflict) {
  const instruction =
    parseSimpleConflictResolution(userText, conflict) ||
    (await parseConflictResolution(userText, conflict));

  if (!instruction || instruction.type !== "resolve_conflict") {
    return makeConflictClarificationMessage(conflict);
  }

  const updates = [];

  const existingResult = await applyConflictTaskInstruction(
    conflict.existingTask,
    instruction.existing_task
  );

  if (existingResult) updates.push(existingResult);

  const newResult = await applyConflictTaskInstruction(
    conflict.newTask,
    instruction.new_task
  );

  if (newResult) updates.push(newResult);

  if (!updates.length && !instruction.mark_resolved) {
    return makeConflictClarificationMessage(conflict);
  }

  await supabase
    .from("task_conflicts")
    .update({
      resolved: true,
      resolution_note: instruction.summary || userText,
    })
    .eq("id", conflict.id);

  const refreshedTasks = await getTasksByIds([
    conflict.existing_task_id,
    conflict.new_task_id,
  ]);

  const existing = refreshedTasks.find((t) => t.id === conflict.existing_task_id);
  const newer = refreshedTasks.find((t) => t.id === conflict.new_task_id);

  const lines = [];
  lines.push("✅ 겹친 일정 조정 완료");
  lines.push("");

  if (updates.length) {
    lines.push("변경 내용");
    updates.forEach((u) => lines.push(`- ${u}`));
    lines.push("");
  } else {
    lines.push("변경 없이 충돌을 처리했어.");
    lines.push("");
  }

  lines.push("현재 일정");

  if (existing && existing.status === "todo") {
    lines.push(`기존: ${formatTaskDateTime(existing)} ${existing.title}`);
  } else {
    lines.push("기존: 삭제/취소됨");
  }

  if (newer && newer.status === "todo") {
    lines.push(`새 일정: ${formatTaskDateTime(newer)} ${newer.title}`);
  } else {
    lines.push("새 일정: 삭제/취소됨");
  }

  return lines.join("\n");
}

function parseSimpleConflictResolution(text, conflict) {
  const cleaned = String(text).replace(/\s/g, "");

  const hasExisting = cleaned.includes("기존");
  const hasNew =
    cleaned.includes("새일정") ||
    cleaned.includes("새로운일정") ||
    cleaned.includes("새거") ||
    cleaned.includes("새로운거") ||
    cleaned.includes("새로운것");

  const bothKeep =
    cleaned.includes("둘다유지") ||
    cleaned.includes("둘다그대로") ||
    cleaned.includes("다유지") ||
    cleaned.includes("둘다그냥");

  const deleteExisting =
    hasExisting && (cleaned.includes("삭제") || cleaned.includes("취소"));

  const deleteNew =
    hasNew && (cleaned.includes("삭제") || cleaned.includes("취소"));

  const time = extractKoreanTime(text, conflict);

  if (bothKeep) {
    return {
      type: "resolve_conflict",
      existing_task: {
        action: "keep",
        due_date: null,
        due_time: null,
        duration_minutes: null,
      },
      new_task: {
        action: "keep",
        due_date: null,
        due_time: null,
        duration_minutes: null,
      },
      mark_resolved: true,
      summary: "둘 다 유지",
    };
  }

  if (deleteExisting) {
    return {
      type: "resolve_conflict",
      existing_task: {
        action: "delete",
        due_date: null,
        due_time: null,
        duration_minutes: null,
      },
      new_task: {
        action: "keep",
        due_date: null,
        due_time: null,
        duration_minutes: null,
      },
      mark_resolved: true,
      summary: "기존 일정 삭제",
    };
  }

  if (deleteNew) {
    return {
      type: "resolve_conflict",
      existing_task: {
        action: "keep",
        due_date: null,
        due_time: null,
        duration_minutes: null,
      },
      new_task: {
        action: "delete",
        due_date: null,
        due_time: null,
        duration_minutes: null,
      },
      mark_resolved: true,
      summary: "새 일정 삭제",
    };
  }

  if (hasNew && time) {
    return {
      type: "resolve_conflict",
      existing_task: {
        action: "keep",
        due_date: null,
        due_time: null,
        duration_minutes: null,
      },
      new_task: {
        action: "move",
        due_date: conflict.newTask.due_date,
        due_time: time,
        duration_minutes: null,
      },
      mark_resolved: true,
      summary: `새 일정을 ${time}로 변경`,
    };
  }

  if (hasExisting && time) {
    return {
      type: "resolve_conflict",
      existing_task: {
        action: "move",
        due_date: conflict.existingTask.due_date,
        due_time: time,
        duration_minutes: null,
      },
      new_task: {
        action: "keep",
        due_date: null,
        due_time: null,
        duration_minutes: null,
      },
      mark_resolved: true,
      summary: `기존 일정을 ${time}로 변경`,
    };
  }

  return null;
}

function extractKoreanTime(text, conflict) {
  const cleaned = String(text).replace(/\s/g, "");
  const match = cleaned.match(/(오전|오후)?(\d{1,2})시(?:(\d{1,2})분)?/);

  if (!match) return null;

  const meridiem = match[1] || null;
  let hour = Number(match[2]);
  const minute = match[3] ? Number(match[3]) : 0;

  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;

  if (meridiem === "오후" && hour < 12) hour += 12;
  if (meridiem === "오전" && hour === 12) hour = 0;

  if (!meridiem) {
    const baseTime =
      conflict?.existingTask?.due_time ||
      conflict?.newTask?.due_time ||
      "18:00";

    const baseHour = Number(String(baseTime).slice(0, 2));

    if (baseHour >= 12 && hour < 12) hour += 12;
  }

  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

async function parseConflictResolution(text, conflict) {
  const today = getKoreaDate();

  try {
    const response = await withTimeout(
      openai.chat.completions.create({
        model: "gpt-4o-mini",
        temperature: 0.1,
        max_tokens: 300,
        messages: [
          {
            role: "system",
            content: `
너는 일정 충돌 해결 비서다.
오늘 날짜는 ${today}이다.
JSON만 출력한다.

{
  "type": "resolve_conflict" 또는 "unknown",
  "existing_task": {
    "action": "keep" 또는 "move" 또는 "delete",
    "due_date": "YYYY-MM-DD" 또는 null,
    "due_time": "HH:MM" 또는 null,
    "duration_minutes": 숫자 또는 null
  },
  "new_task": {
    "action": "keep" 또는 "move" 또는 "delete",
    "due_date": "YYYY-MM-DD" 또는 null,
    "due_time": "HH:MM" 또는 null,
    "duration_minutes": 숫자 또는 null
  },
  "mark_resolved": true 또는 false,
  "summary": "짧은 요약"
}
`,
          },
          {
            role: "user",
            content: JSON.stringify({
              user_text: text,
              existing_task: conflict.existingTask,
              new_task: conflict.newTask,
            }),
          },
        ],
      }),
      1800
    );

    const content = response.choices?.[0]?.message?.content || "{}";
    return safeJsonParseObject(content);
  } catch {
    return null;
  }
}

async function applyConflictTaskInstruction(task, instruction) {
  if (!instruction || instruction.action === "keep") return null;

  if (instruction.action === "delete") {
    const { error } = await supabase
      .from("tasks")
      .update({
        status: "deleted",
        updated_at: new Date().toISOString(),
      })
      .eq("id", task.id);

    if (error) return null;
    return `${task.title} 삭제/취소`;
  }

  if (instruction.action === "move") {
    const nextDate = instruction.due_date || task.due_date;
    const nextTime = normalizeTime(instruction.due_time) || task.due_time;
    const nextDuration =
      normalizeDuration(instruction.duration_minutes) ?? task.duration_minutes;

    if (!nextDate && !nextTime) return null;

    const { error } = await supabase
      .from("tasks")
      .update({
        due_date: nextDate,
        due_time: nextTime,
        duration_minutes: nextDuration,
        updated_at: new Date().toISOString(),
      })
      .eq("id", task.id);

    if (error) return null;

    const before = `${formatTaskDateTime(task)} ${task.title}`;
    const after = `${formatTaskDateTime({
      ...task,
      due_date: nextDate,
      due_time: nextTime,
      duration_minutes: nextDuration,
    })} ${task.title}`;

    return `${before} → ${after}`;
  }

  return null;
}

function makeConflictClarificationMessage(conflict) {
  return [
    "겹친 일정 조정 방법을 조금 더 구체적으로 말해줘.",
    "",
    `기존: ${formatTaskDateTime(conflict.existingTask)} ${
      conflict.existingTask.title
    }`,
    `새 일정: ${formatTaskDateTime(conflict.newTask)} ${conflict.newTask.title}`,
    "",
    "예시:",
    "기존 일정은 7시로 미루고 새 일정은 그대로 해줘",
    "새 일정은 8시로 바꿔줘",
    "둘 다 유지해줘",
    "기존 일정 삭제해줘",
  ].join("\n");
}

async function getTasksByIds(ids) {
  const { data, error } = await supabase
    .from("tasks")
    .select("*")
    .in("id", ids);

  if (error || !data) return [];
  return data;
}

/* =========================
   충돌 감지
========================= */

async function findConflicts(userId, newRows) {
  const conflicts = [];
  const timedRows = newRows.filter((row) => row.due_date && row.due_time);

  for (let i = 0; i < timedRows.length; i++) {
    for (let j = i + 1; j < timedRows.length; j++) {
      const a = timedRows[i];
      const b = timedRows[j];

      if (a.due_date !== b.due_date) continue;

      if (isOverlapping(a, b)) {
        conflicts.push({
          type: "new-new",
          existingTask: a,
          newTask: b,
        });
      }
    }
  }

  const insertedIds = new Set(timedRows.map((row) => row.id));

  for (const row of timedRows) {
    const { data, error } = await supabase
      .from("tasks")
      .select("*")
      .eq("user_id", userId)
      .eq("status", "todo")
      .eq("due_date", row.due_date)
      .not("due_time", "is", null);

    if (error || !data) continue;

    data.forEach((existing) => {
      if (insertedIds.has(existing.id)) return;

      if (isOverlapping(row, existing)) {
        conflicts.push({
          type: "existing-new",
          existingTask: existing,
          newTask: row,
        });
      }
    });
  }

  return conflicts;
}

async function saveConflictRecords(userId, conflicts) {
  if (!conflicts.length) return;

  const records = conflicts
    .filter((c) => c.existingTask?.id && c.newTask?.id)
    .map((c) => ({
      user_id: userId,
      existing_task_id: c.existingTask.id,
      new_task_id: c.newTask.id,
      conflict_date: c.newTask.due_date || c.existingTask.due_date,
      resolved: false,
    }));

  if (!records.length) return;

  await supabase.from("task_conflicts").insert(records);
}

function isOverlapping(a, b) {
  const aStart = timeToMinutes(a.due_time);
  const bStart = timeToMinutes(b.due_time);

  if (aStart === null || bStart === null) return false;

  const aDuration = getEffectiveDuration(a);
  const bDuration = getEffectiveDuration(b);

  const aEnd = aStart + aDuration;
  const bEnd = bStart + bDuration;

  return aStart < bEnd && bStart < aEnd;
}

function getEffectiveDuration(task) {
  if (task.duration_minutes && Number(task.duration_minutes) > 0) {
    return Number(task.duration_minutes);
  }

  if (task.type === "event") return 60;
  return 30;
}

function makeConflictNotice(conflicts) {
  if (!conflicts.length) return "";

  const lines = [];
  lines.push("⚠️ 일정 겹침 감지\n");

  conflicts.slice(0, 3).forEach((conflict, index) => {
    lines.push(`${index + 1}. ${conflict.newTask.due_date}`);
    lines.push(`기존: ${formatConflictTask(conflict.existingTask)}`);
    lines.push(`새 일정: ${formatConflictTask(conflict.newTask)}`);
    lines.push("");
  });

  lines.push("이렇게 말하면 조정할 수 있어:");
  lines.push("“기존 일정은 7시로 미루고 새 일정은 그대로 해줘”");
  lines.push("“새 일정은 8시로 바꿔줘”");
  lines.push("“둘 다 유지해줘”\n\n");

  return lines.join("\n");
}

/* =========================
   포맷/정책
========================= */

function categorizeTask(task) {
  const text = `${task.title || ""} ${task.memo || ""}`.replace(/\s/g, "");

  const externalKeywords = [
    "병원",
    "치과",
    "피부과",
    "약속",
    "외식",
    "회의",
    "미팅",
    "면접",
    "수업",
    "강의",
    "알바",
    "출근",
    "예약",
    "상담",
    "스터디",
    "방문",
    "행사",
    "부트캠프",
    "캠프",
  ];

  const deadlineKeywords = [
    "마감",
    "제출",
    "지원서",
    "포트폴리오",
    "포폴",
    "발표",
    "시험",
    "과제",
  ];

  const selfDevKeywords = [
    "영어",
    "단어",
    "토익",
    "운동",
    "독서",
    "공부",
    "복습",
    "자기계발",
  ];

  if (externalKeywords.some((word) => text.includes(word))) {
    return "external_fixed";
  }

  if (deadlineKeywords.some((word) => text.includes(word))) {
    return "deadline";
  }

  if (selfDevKeywords.some((word) => text.includes(word))) {
    return "self_development";
  }

  if (task.type === "event" && task.due_time) {
    return "external_fixed";
  }

  return "flexible";
}

function applyPriorityPolicy(task) {
  const category = categorizeTask(task);

  if (category === "external_fixed") return "high";

  if (category === "deadline") {
    if (task.due_date && daysUntil(task.due_date) <= 2) return "high";
    return "medium";
  }

  if (category === "self_development") return "medium";

  if (!task.due_date) return "low";

  return task.priority || "medium";
}

function formatConflictTask(task) {
  const range = formatTimeRange(task);
  return `${range} ${task.title}`.trim();
}

function formatTaskLine(t) {
  const timeRange = formatTimeRange(t);
  const duration = formatDuration(t.duration_minutes);

  if (timeRange && duration) return `□ ${timeRange} ${t.title} (${duration})`;
  if (timeRange) return `□ ${timeRange} ${t.title}`;
  if (duration) return `□ ${t.title} (${duration})`;
  return `□ ${t.title}`;
}

function formatTaskDateTime(t) {
  const date = t.due_date ? `📅 ${t.due_date}` : "📅 날짜 미정";
  const timeRange = formatTimeRange(t);
  const duration = formatDuration(t.duration_minutes);

  if (timeRange && duration) return `${date} ${timeRange} (${duration})`;
  if (timeRange) return `${date} ${timeRange}`;
  if (duration) return `${date} (${duration})`;
  return date;
}

function formatTimeRange(task) {
  if (!task.due_time) return "";

  const start = String(task.due_time).slice(0, 5);
  const duration = Number(task.duration_minutes);

  if (!duration || duration <= 0) return start;

  const startMinutes = timeToMinutes(start);
  if (startMinutes === null) return start;

  const endMinutes = startMinutes + duration;
  const end = minutesToTime(endMinutes);

  return `${start}~${end}`;
}

function formatDuration(minutes) {
  const value = Number(minutes);

  if (!value || value <= 0) return "";

  const h = Math.floor(value / 60);
  const m = value % 60;

  if (h > 0 && m > 0) return `${h}시간 ${m}분`;
  if (h > 0) return `${h}시간`;
  return `${m}분`;
}

function normalizeTime(time) {
  if (!time) return null;

  const value = String(time).trim();

  if (/^\d{2}:\d{2}:\d{2}$/.test(value)) return value;
  if (/^\d{2}:\d{2}$/.test(value)) return `${value}:00`;

  return null;
}

function normalizeDuration(duration) {
  if (duration === null || duration === undefined) return null;

  const value = Number(duration);

  if (!Number.isFinite(value)) return null;
  if (value <= 0) return null;
  if (value > 24 * 60) return null;

  return Math.round(value);
}

/* =========================
   삭제 보조
========================= */

function fallbackDeleteTarget(text) {
  return String(text)
    .replace(/삭제해줘/g, " ")
    .replace(/삭제/g, " ")
    .replace(/지워줘/g, " ")
    .replace(/지워/g, " ")
    .replace(/없애줘/g, " ")
    .replace(/없애/g, " ")
    .replace(/취소해줘/g, " ")
    .replace(/취소/g, " ")
    .replace(/빼줘/g, " ")
    .replace(/빼/g, " ")
    .replace(/일정/g, " ")
    .replace(/할일/g, " ")
    .replace(/할 일/g, " ")
    .replace(/오늘/g, " ")
    .replace(/내일/g, " ")
    .replace(/오전/g, " ")
    .replace(/오후/g, " ")
    .replace(/\d{1,2}시(\d{1,2}분)?/g, " ")
    .trim();
}

function fallbackDeleteDate(text) {
  const cleaned = String(text).replace(/\s/g, "");

  if (cleaned.includes("오늘")) return getKoreaDate();
  if (cleaned.includes("내일")) return addDays(getKoreaDate(), 1);

  return null;
}

function fallbackDeleteTime(text) {
  const cleaned = String(text).replace(/\s/g, "");
  const match = cleaned.match(/(오전|오후)?(\d{1,2})시(?:(\d{1,2})분)?/);

  if (!match) return null;

  const meridiem = match[1] || null;
  let hour = Number(match[2]);
  const minute = match[3] ? Number(match[3]) : 0;

  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;

  if (meridiem === "오후" && hour < 12) hour += 12;
  if (meridiem === "오전" && hour === 12) hour = 0;

  if (!meridiem && hour >= 1 && hour <= 11) hour += 12;

  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00`;
}

function isAllDeleteText(text) {
  const cleaned = String(text).replace(/\s/g, "");
  return (
    cleaned.includes("전부") ||
    cleaned.includes("모두") ||
    cleaned.includes("다삭제") ||
    cleaned.includes("다지워")
  );
}

function normalizeSearchText(text) {
  return String(text)
    .toLowerCase()
    .replace(/\s/g, "")
    .replace(/[^\p{L}\p{N}]/gu, "");
}

function looseTokenMatch(haystack, target) {
  const rawTokens = String(target)
    .split(/[\s,./|]+/)
    .map((t) => normalizeSearchText(t))
    .filter((t) => t.length >= 2);

  if (!rawTokens.length) return false;

  return rawTokens.some((token) => haystack.includes(token));
}

/* =========================
   날짜 계산
========================= */

function getKoreaDate() {
  const now = new Date();
  const korea = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  return korea.toISOString().slice(0, 10);
}

function addDays(dateString, days) {
  const date = new Date(`${dateString}T00:00:00+09:00`);
  date.setDate(date.getDate() + days);
  return toDateStringLocal(date);
}

function daysUntil(dateString) {
  const today = new Date(`${getKoreaDate()}T00:00:00+09:00`);
  const target = new Date(`${dateString}T00:00:00+09:00`);
  const diff = target.getTime() - today.getTime();
  return Math.ceil(diff / (1000 * 60 * 60 * 24));
}

function getNextWeekRange(todayString) {
  const today = new Date(`${todayString}T00:00:00+09:00`);
  const day = today.getDay();
  const daysUntilNextMonday = ((8 - day) % 7) || 7;

  const start = new Date(today);
  start.setDate(today.getDate() + daysUntilNextMonday);

  const end = new Date(start);
  end.setDate(start.getDate() + 6);

  return {
    startDate: toDateStringLocal(start),
    endDate: toDateStringLocal(end),
  };
}

function getNextWeekdayDate(todayString, weekdayKorean) {
  const map = {
    일: 0,
    월: 1,
    화: 2,
    수: 3,
    목: 4,
    금: 5,
    토: 6,
  };

  const targetDay = map[weekdayKorean];
  if (targetDay === undefined) return null;

  const today = new Date(`${todayString}T00:00:00+09:00`);
  const currentDay = today.getDay();

  let diff = targetDay - currentDay;
  if (diff <= 0) diff += 7;

  diff += 7;

  const target = new Date(today);
  target.setDate(today.getDate() + diff);

  return toDateStringLocal(target);
}

function getMonthRangeFromDate(todayString, offsetMonths = 0) {
  const today = new Date(`${todayString}T00:00:00+09:00`);
  const year = today.getFullYear();
  const month = today.getMonth() + offsetMonths;

  const start = new Date(year, month, 1);
  const end = new Date(year, month + 1, 0);

  return {
    startDate: toDateStringLocal(start),
    endDate: toDateStringLocal(end),
  };
}

function getSpecificMonthRange(todayString, monthNumber) {
  const today = new Date(`${todayString}T00:00:00+09:00`);
  const currentYear = today.getFullYear();
  const currentMonth = today.getMonth() + 1;

  const year = monthNumber >= currentMonth ? currentYear : currentYear + 1;

  const start = new Date(year, monthNumber - 1, 1);
  const end = new Date(year, monthNumber, 0);

  return {
    year,
    startDate: toDateStringLocal(start),
    endDate: toDateStringLocal(end),
  };
}

function makeDateString(year, month, day) {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(
    2,
    "0"
  )}-${String(day).padStart(2, "0")}`;
}

function toDateStringLocal(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function timeToMinutes(time) {
  if (!time) return null;

  const value = String(time).slice(0, 5);
  const [h, m] = value.split(":").map(Number);

  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;

  return h * 60 + m;
}

function minutesToTime(totalMinutes) {
  const normalized = ((totalMinutes % 1440) + 1440) % 1440;
  const h = Math.floor(normalized / 60);
  const m = normalized % 60;

  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

/* =========================
   JSON/공통
========================= */

function safeJsonParseArray(content) {
  try {
    const cleaned = String(content)
      .replace(/```json/g, "")
      .replace(/```/g, "")
      .trim();

    const parsed = JSON.parse(cleaned);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.error("JSON PARSE ERROR:", err.message, content);
    return [];
  }
}

function safeJsonParseObject(content) {
  try {
    const cleaned = String(content)
      .replace(/```json/g, "")
      .replace(/```/g, "")
      .trim();

    return JSON.parse(cleaned);
  } catch (err) {
    console.error("JSON PARSE ERROR:", err.message, content);
    return null;
  }
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("응답 시간 초과")), ms)
    ),
  ]);
}

function kakaoText(text) {
  return {
    version: "2.0",
    template: {
      outputs: [
        {
          simpleText: {
            text,
          },
        },
      ],
    },
  };
}

const PORT = process.env.PORT || 3000;

if (process.env.VERCEL !== "1") {
  app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
  });
}

export default app;