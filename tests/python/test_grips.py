import unittest

from py_modules.decky_vox_grips import GripReports


def deck_state(grips=0):
    report = bytearray(64)
    report[:4] = b"\x01\x00\x09\x40"
    report[8:16] = grips.to_bytes(8, "little")
    return bytes(report)


class GripReportTests(unittest.TestCase):
    def test_r4_reports_both_physical_edges_and_no_repeats(self):
        reports = GripReports()
        self.assertEqual(reports.feed(deck_state()), [])
        self.assertEqual(reports.feed(deck_state(1 << 42)), [("R4", True)])
        self.assertEqual(reports.feed(deck_state(1 << 42)), [])
        self.assertEqual(reports.feed(deck_state()), [("R4", False)])

    def test_invalid_packets_do_not_change_held_state_or_arm_a_new_session(self):
        reports = GripReports()
        self.assertEqual(reports.feed(deck_state(1 << 42)), [])
        self.assertEqual(reports.feed(deck_state()[:-1]), [])
        self.assertEqual(reports.feed(bytes(64)), [])
        self.assertEqual(reports.feed(deck_state()), [("R4", False)])

    def test_releases_are_delivered_before_presses_in_the_same_packet(self):
        reports = GripReports()
        reports.feed(deck_state((1 << 41) | (1 << 15)))
        self.assertEqual(
            reports.feed(deck_state((1 << 42) | (1 << 16))),
            [("L4", False), ("L5", False), ("R4", True), ("R5", True)],
        )
