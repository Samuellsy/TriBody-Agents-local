"""Task name summariser: keeps the actionable head, drops the verbatim brief."""
import unittest

from tribody.titles import is_brief_template, summarize_task_title, title_from_brief


class TaskTitleTests(unittest.TestCase):
    def test_drops_verbatim_brief_after_marker(self):
        brief = "新单 V1.8 首轮，DSH 独立开发、自测、自修。用户原话「把之前这个项目合并到教师工作台」"
        self.assertEqual(summarize_task_title(brief), "新单 V1.8 首轮，DSH 独立开发、自测、自修")

    def test_short_title_is_unchanged(self):
        self.assertEqual(summarize_task_title("只回复两个大写字母：OK"), "只回复两个大写字母：OK")

    def test_long_single_sentence_is_capped(self):
        title = "把 GitHub 上的三体同步一下并且安装桌面文件同时检查执行器是否能够正常运行"
        out = summarize_task_title(title, limit=20)
        self.assertLessEqual(len(out), 21)
        self.assertTrue(out.endswith("…"))

    def test_empty_input(self):
        self.assertEqual(summarize_task_title(""), "")
        self.assertEqual(summarize_task_title(None), "")  # type: ignore[arg-type]

    def test_english_verbatim_marker(self):
        self.assertEqual(
            summarize_task_title("Fix the CSV export; the user said \"make it faster\""),
            "Fix the CSV export",
        )

    def test_leading_ticket_number_is_dropped(self):
        out = summarize_task_title("# 8788 教研审校第一批（首轮，DSH 开发，Codex 验收）")
        self.assertTrue(out.startswith("教研审校第一批"), out)
        self.assertNotIn("8788", out)
        self.assertLessEqual(len(out), 27)

    def test_short_ticket_number_is_dropped_without_truncation(self):
        self.assertEqual(summarize_task_title("# 12 组卷导出"), "组卷导出")


class BriefTitleTests(unittest.TestCase):
    BRIEF = "\n".join([
        "任务 / 轮次 / 执行者 / 工作目录：",
        "- 任务编号：V1.9-R2（Batch 0 + Batch 1：面向后续合并代码的 4 大业务真模块收口与 P0 闭环打通）",
        "- 轮次：1",
        "- 执行者：DSH",
        "- 工作目录：D:\\work\\xintian",
        "",
        "目标与交付物：",
    ])

    def test_template_header_is_not_a_task_name(self):
        self.assertTrue(is_brief_template("任务 / 轮次 / 执行者 / 工作目录："))
        self.assertFalse(is_brief_template("新单 V1.8 首轮"))
        self.assertEqual(summarize_task_title("任务 / 轮次 / 执行者 / 工作目录："), "")

    def test_title_comes_from_task_number_field(self):
        out = title_from_brief(self.BRIEF)
        self.assertTrue(out.startswith("V1.9-R2"), out)
        self.assertIn("Batch 0", out)

    def test_heading_task_goal_becomes_title(self):
        out = title_from_brief("# 任务目标：完成 AI 审校产品 3 阶引擎核心模块升级\n\n工作目录：`D:\\x`")
        self.assertTrue(out.startswith("完成 AI 审校产品"), out)

    def test_plain_brief_falls_back_to_first_line(self):
        self.assertEqual(title_from_brief("只回复两个大写字母：OK"), "只回复两个大写字母：OK")
        self.assertEqual(title_from_brief(""), "")


if __name__ == "__main__":
    unittest.main()