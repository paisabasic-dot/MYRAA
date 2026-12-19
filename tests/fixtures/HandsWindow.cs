// An isolated Windows Forms target for test:hands:windows. No file or network access.
using System;
using System.Drawing;
using System.Windows.Forms;

class HandsWindow : Form {
    private bool passive;
    protected override bool ShowWithoutActivation { get { return passive; } }

    [STAThread]
    static void Main(string[] args) {
        Application.EnableVisualStyles();
        bool test = Array.IndexOf(args, "--read-only") >= 0;
        var form = new HandsWindow {
            passive = test,
            Text = "MYRAA • desktop test", ClientSize = new Size(490, 270),
            StartPosition = FormStartPosition.CenterScreen
        };
        var heading = new Label { Text = "Sample 4711", Font = new Font("Segoe UI", 20), AutoSize = true, Location = new Point(20, 15) };
        var note = new TextBox { AccessibleName = "Note", Location = new Point(20, 78), Width = 440 };
        var choice = new ComboBox { AccessibleName = "Color", Location = new Point(20, 125), Width = 210, DropDownStyle = ComboBoxStyle.DropDownList };
        choice.Items.AddRange(new object[] { "Indigo", "Teal", "Amber" });
        choice.SelectedIndex = 0;
        var check = new Button { Text = "Check note", Location = new Point(20, 180), Width = 155, Height = 40 };
        check.Click += delegate { heading.Text = note.Text + " " + choice.SelectedItem; };
        var duplicate = new Button { Text = "More", Location = new Point(210, 180), Width = 95, Height = 40 };
        var second = new Button { Text = "More", Location = new Point(320, 180), Width = 95, Height = 40 };
        form.Controls.AddRange(new Control[] { heading, note, choice, check, duplicate, second });
        var timer = new System.Windows.Forms.Timer { Interval = test ? 12000 : 85000 };
        timer.Tick += delegate { form.Close(); };
        form.Shown += delegate {
            timer.Start();
            if (!test) form.Activate();
            Console.WriteLine(form.Handle.ToInt64());
            Console.Out.Flush();
        };
        Application.Run(form);
    }
}
